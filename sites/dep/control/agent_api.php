<?php
// Agent CLI API: one JSON request on stdin, one JSON response on stdout.
// Reachable only through an SSH forced command on the panel host; the web
// SAPI is refused here as a second barrier.
if (PHP_SAPI !== 'cli') { http_response_code(404); exit; }
ini_set('display_errors', '0');
require_once __DIR__ . '/operations.php';
require_once __DIR__ . '/api.php';
require_once __DIR__ . '/branches.php';

class AgentApiError extends RuntimeException {
    public $apiCode; public $exitCode; public $data;
    public function __construct($apiCode, $exitCode, $message, $data = []) {
        parent::__construct($message);
        $this->apiCode = $apiCode; $this->exitCode = $exitCode; $this->data = $data;
    }
}
function agentFail($apiCode, $exitCode, $message, $data = []) { throw new AgentApiError($apiCode, $exitCode, $message, $data); }
function agentFlag($reg, $key) { return ($reg[$key] ?? '') === '1'; }

function agentReply($status, $apiCode, $exitCode, $message, $data, $cmd) {
    if (!isset($GLOBALS['ops_id'])) opsInit($cmd, true);
    opsWrite($cmd, $status === 'ok' ? 'ok' : $status, ['code' => $apiCode]);
    $GLOBALS['ops_done'] = true;
    echo json_encode(['v' => 1, 'status' => $status, 'code' => $apiCode, 'message' => $message, 'data' => $data], JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES) . "\n";
    exit($exitCode);
}

function agentLoadAgent($name, $token) {
    if (!is_string($name) || !preg_match('/^[a-z0-9_-]+$/D', $name)) agentFail('authn', 2, 'Доступ запрещён.');
    $file = dirname(__DIR__) . '/agents/' . $name . '.env';
    if (!is_file($file)) agentFail('authn', 2, 'Доступ запрещён.');
    try { $reg = loadEnv($file); } catch (Throwable $e) { agentFail('authn', 2, 'Доступ запрещён.'); }
    $hash = strtolower(trim((string)($reg['AGENT_TOKEN_SHA256'] ?? '')));
    if ($hash === '' || !is_string($token) || !hash_equals($hash, hash('sha256', $token))) agentFail('authn', 2, 'Доступ запрещён.');
    return $reg;
}

function agentProject($reg, $name, $projectRaw) {
    if (!is_string($projectRaw) || !preg_match('/^[A-Za-z0-9_-]+$/D', $projectRaw)) agentFail('validation', 4, 'Некорректный проект.');
    if (!in_array($projectRaw, fcList($reg['AGENT_PROJECTS'] ?? ''), true)) agentFail('authz', 3, 'Нет доступа к проекту.');
    try { $env = loadEnv(dirname(__DIR__) . '/projects/' . $projectRaw . '.env'); }
    catch (Throwable $e) { agentFail('validation', 4, 'Проект недоступен.'); }
    return [$projectRaw, $env];
}

function agentResolveTarget($reg, $allTargets, $targetRaw) {
    if (!is_string($targetRaw) || $targetRaw === '' || !isset($allTargets[$targetRaw])) agentFail('authz', 3, 'Цель недоступна.');
    $dir = $allTargets[$targetRaw];
    if ($dir['type'] === 'prod' && !agentFlag($reg, 'AGENT_PROD')) agentFail('authz', 3, 'Цель недоступна.');
    $GLOBALS['ops_context']['target'] = $targetRaw;
    return $dir;
}

function agentBranch($raw) {
    if (!is_string($raw) || $raw === '' || strlen($raw) > 220 || $raw[0] === '-' || preg_match('/[\x00-\x20\x7f]/', $raw)) agentFail('validation', 4, 'Некорректная ветка.');
    $GLOBALS['ops_context']['branch'] = $raw;
    return $raw;
}

function agentUploadDir($agentName) {
    $dir = sys_get_temp_dir() . '/dep-agent-uploads/' . $agentName;
    if (!is_dir($dir)) { @mkdir($dir, 0700, true); @chmod($dir, 0700); }
    return $dir;
}

function agentRemotePath($raw) {
    $fail = static function () { agentFail('validation', 4, 'Недопустимый путь назначения.'); };
    if (!is_string($raw) || $raw === '' || strlen($raw) > 500 || $raw[0] === '/' || preg_match('/[\x00-\x1f\x7f\\\\]/', $raw)) $fail();
    $parts = explode('/', $raw);
    foreach ($parts as $p) { if ($p === '' || $p === '.' || $p === '..' || $p === '.git' || $p === '.dep-control') $fail(); }
    $base = strtolower($parts[count($parts) - 1]);
    if ($base === '.env' || strpos($base, '.env.') === 0) $fail();
    foreach (['*.pem', '*.key', '*.p12', '*.pfx', '*.log', '*.sql', '*.sql.gz', '*.dump'] as $pat) {
        if (fnmatch($pat, $base)) $fail();
    }
    foreach (['id_rsa', 'id_ed25519', 'id_ecdsa', 'id_dsa'] as $nm) { if ($base === $nm) $fail(); }
    $ext = strtolower(pathinfo($base, PATHINFO_EXTENSION));
    foreach (['php', 'phtml', 'phar', 'sh', 'bash', 'py', 'pl', 'cgi', 'exe', 'dll', 'so'] as $bad) {
        if ($ext === $bad) $fail();
    }
    return implode('/', $parts);
}

function agentUploadLoad($agentName, $idRaw) {
    if (!is_string($idRaw) || !preg_match('/^[a-f0-9]{32}$/D', $idRaw)) agentFail('validation', 4, 'Загрузка не найдена.');
    $dir = agentUploadDir($agentName);
    $metaPath = $dir . '/' . $idRaw . '.json';
    if (!is_file($metaPath)) agentFail('validation', 4, 'Загрузка не найдена.');
    $meta = json_decode((string)@file_get_contents($metaPath), true);
    if (!is_array($meta) || ($meta['agent'] ?? '') !== $agentName) agentFail('validation', 4, 'Загрузка не найдена.');
    return [$meta, $dir . '/' . $idRaw . '.part', $metaPath];
}

$rawInput = stream_get_contents(STDIN);
$req = (is_string($rawInput) && strlen($rawInput) <= 2097152) ? json_decode($rawInput, true) : null;
if (!is_array($req) || ($req['v'] ?? null) !== 1) {
    opsInit('invalid', true);
    agentReply('error', 'validation', 4, 'Некорректный запрос.', [], 'invalid');
}
$cmd = $req['cmd'] ?? '';
$knownCmds = ['hello', 'targets', 'branches', 'status', 'check', 'preview', 'deploy', 'sync', 'logs', 'upload_begin', 'upload_chunk', 'upload_commit', 'upload_abort'];
foreach (['project', 'target', 'branch'] as $k) {
    if (isset($req[$k]) && is_string($req[$k])) $GLOBALS['ops_context'][$k] = $req[$k];
}
$agentName = $req['agent'] ?? '';
if (is_string($agentName) && preg_match('/^[a-z0-9_-]+$/D', $agentName)) $GLOBALS['ops_agent'] = $agentName;

try {
    if (!is_string($cmd) || !in_array($cmd, $knownCmds, true)) agentFail('validation', 4, 'Неизвестная команда.');
    $reg = agentLoadAgent($agentName, $req['token'] ?? null);
    $GLOBALS['ops_user'] = $agentName;
    opsInit($cmd, true);

    if ($cmd === 'hello') {
        agentReply('ok', 'ok', 0, 'ok', [
            'agent' => $agentName,
            'projects' => fcList($reg['AGENT_PROJECTS'] ?? ''),
            'flags' => ['deploy' => agentFlag($reg, 'AGENT_DEPLOY'), 'prod' => agentFlag($reg, 'AGENT_PROD'), 'upload' => agentFlag($reg, 'AGENT_UPLOAD')],
        ], $cmd);
    }

    [$project, $env] = agentProject($reg, $agentName, $req['project'] ?? null);
    $GLOBALS['ops_context']['project'] = $project;
    $allTargets = visibleTargets($env, $agentName);
    $confirmKey = hash_hmac('sha256', 'fc-confirm-v1', strtolower(trim((string)($reg['AGENT_TOKEN_SHA256'] ?? ''))));
    $isUpload = strpos($cmd, 'upload_') === 0;

    if ($isUpload && !agentFlag($reg, 'AGENT_UPLOAD')) agentFail('authz', 3, 'Нет права загрузки файлов.');
    if (in_array($cmd, ['deploy', 'sync', 'preview'], true) && !agentFlag($reg, 'AGENT_DEPLOY')) agentFail('authz', 3, 'Нет права деплоя.');

    switch ($cmd) {
        case 'targets':
            $list = [];
            foreach ($allTargets as $d) $list[] = ['name' => $d['name'], 'type' => $d['type'], 'guard' => !empty($d['guard']), 'path' => $d['path']];
            agentReply('ok', 'ok', 0, 'ok', ['project' => $project, 'targets' => $list], $cmd);
        case 'branches':
            $targetRaw = $req['target'] ?? '';
            $dir = ($targetRaw !== '') ? agentResolveTarget($reg, $allTargets, $targetRaw) : (reset($allTargets) ?: null);
            if (!$dir) agentFail('authz', 3, 'Цель недоступна.');
            agentReply('ok', 'ok', 0, 'ok', projectBranches($env, $dir), $cmd);
        case 'status':
            $dir = agentResolveTarget($reg, $allTargets, $req['target'] ?? null);
            $r = directoryStatuses($env, [$dir]);
            agentReply('ok', 'ok', 0, 'ok', $r['targets'][0] ?? ['name' => $dir['name'], 'state' => 'unknown'], $cmd);
        case 'check':
            $dir = agentResolveTarget($reg, $allTargets, $req['target'] ?? null);
            if (empty($dir['guard'])) agentFail('validation', 4, 'Контроль доступен только для защищённых целей.');
            $branch = agentBranch($req['branch'] ?? null);
            agentReply('ok', 'ok', 0, 'ok', fcRun('check', $dir['name'], $dir, $env, $agentName, $project, ['branch' => $branch], $confirmKey), $cmd);
        case 'preview':
            $dir = agentResolveTarget($reg, $allTargets, $req['target'] ?? null);
            $branch = agentBranch($req['branch'] ?? null);
            $for = $req['for'] ?? 'deploy';
            if (!in_array($for, ['deploy', 'sync'], true)) agentFail('validation', 4, 'Некорректный запрос предпросмотра.');
            if (!empty($dir['guard'])) {
                $result = fcRun($for, $dir['name'], $dir, $env, $agentName, $project, ['branch' => $branch, 'maintenance' => true], $confirmKey);
                if (isset($result['confirmation'])) agentReply('confirmation_required', 'preview', 5, 'Требуется подтверждение.', $result, $cmd);
                agentReply('ok', 'ok', 0, 'ok', $result, $cmd);
            }
            if ($for === 'sync') agentFail('validation', 4, 'Синхронизация доступна только для защищённых целей.');
            $cats = projectBranches($env, $dir);
            if (!in_array($branch, $cats['branches'] ?? [], true)) agentFail('validation', 4, 'Ветка не найдена.');
            agentReply('ok', 'ok', 0, 'ok', ['dry_run' => true, 'branch' => $branch, 'target' => $dir['name'], 'type' => $dir['type']], $cmd);
        case 'deploy':
        case 'sync':
            $dir = agentResolveTarget($reg, $allTargets, $req['target'] ?? null);
            $branch = agentBranch($req['branch'] ?? null);
            if ($cmd === 'sync' && empty($dir['guard'])) agentFail('validation', 4, 'Синхронизация доступна только для защищённых целей.');
            if (!empty($dir['guard'])) {
                $input = ['branch' => $branch, 'maintenance' => true];
                if (isset($req['confirmation']) && is_string($req['confirmation']) && $req['confirmation'] !== '') $input['confirmation'] = $req['confirmation'];
                $result = fcRun($cmd, $dir['name'], $dir, $env, $agentName, $project, $input, $confirmKey);
                if (isset($result['confirmation']) && !isset($input['confirmation'])) agentReply('confirmation_required', 'preview', 5, 'Требуется подтверждение.', $result, $cmd);
                agentReply('ok', 'ok', 0, 'ok', $result, $cmd);
            }
            agentReply('ok', 'ok', 0, 'ok', standardDeploy($env, $dir, $agentName, $branch), $cmd);
        case 'logs':
            $targetFilter = $req['target'] ?? '';
            if (!is_string($targetFilter)) agentFail('validation', 4, 'Некорректный запрос.');
            $limit = isset($req['limit']) && is_int($req['limit']) ? max(1, min(500, $req['limit'])) : 50;
            $rows = [];
            $logPath = dirname(__DIR__) . '/operations.log.php';
            if (is_file($logPath)) {
                foreach ((array)@file($logPath, FILE_IGNORE_NEW_LINES) as $line) {
                    if (strpos($line, '<?php') === 0) continue;
                    $row = json_decode($line, true);
                    if (!is_array($row)) continue;
                    if (($row['project'] ?? '') !== $project) continue;
                    if ($targetFilter !== '' && ($row['target'] ?? '') !== $targetFilter) continue;
                    $rows[] = $row;
                }
            }
            agentReply('ok', 'ok', 0, 'ok', ['project' => $project, 'target' => $targetFilter === '' ? null : $targetFilter, 'entries' => array_slice($rows, -$limit)], $cmd);
        case 'upload_begin':
            $dir = agentResolveTarget($reg, $allTargets, $req['target'] ?? null);
            $remote = agentRemotePath($req['remote'] ?? null);
            $size = $req['size'] ?? null;
            $sha = $req['sha256'] ?? null;
            if (!is_int($size) || $size < 1 || $size > 33554432 || !is_string($sha) || !preg_match('/^[a-f0-9]{64}$/D', strtolower($sha))) agentFail('validation', 4, 'Некорректные размер или SHA-256 файла.');
            $id = bin2hex(random_bytes(16));
            $udir = agentUploadDir($agentName);
            file_put_contents($udir . '/' . $id . '.part', '', LOCK_EX);
            file_put_contents($udir . '/' . $id . '.json', json_encode(['agent' => $agentName, 'project' => $project, 'target' => $dir['name'], 'remote' => $remote, 'size' => $size, 'sha256' => strtolower($sha)]), LOCK_EX);
            agentReply('ok', 'ok', 0, 'ok', ['upload_id' => $id, 'chunk_size' => 524288], $cmd);
        case 'upload_chunk':
            $dir = agentResolveTarget($reg, $allTargets, $req['target'] ?? null);
            [$meta, $partPath] = agentUploadLoad($agentName, $req['upload_id'] ?? null);
            if (($meta['project'] ?? '') !== $project || ($meta['target'] ?? '') !== $dir['name']) agentFail('validation', 4, 'Загрузка не найдена.');
            $offset = $req['offset'] ?? null;
            $dataB64 = $req['data_b64'] ?? null;
            $current = @filesize($partPath);
            if (!is_int($offset) || !is_string($dataB64) || $current === false || $offset !== $current) agentFail('validation', 4, 'Некорректное смещение чанка.', ['expected_offset' => $current === false ? 0 : $current]);
            $chunk = base64_decode($dataB64, true);
            if ($chunk === false || strlen($chunk) > 524288) agentFail('validation', 4, 'Некорректный чанк.');
            file_put_contents($partPath, $chunk, FILE_APPEND | LOCK_EX);
            agentReply('ok', 'ok', 0, 'ok', ['upload_id' => $req['upload_id'], 'offset' => $current + strlen($chunk)], $cmd);
        case 'upload_commit':
            $dir = agentResolveTarget($reg, $allTargets, $req['target'] ?? null);
            [$meta, $partPath, $metaPath] = agentUploadLoad($agentName, $req['upload_id'] ?? null);
            if (($meta['project'] ?? '') !== $project || ($meta['target'] ?? '') !== $dir['name']) agentFail('validation', 4, 'Загрузка не найдена.');
            $actualSize = @filesize($partPath);
            $actualSha = $actualSize === false ? '' : hash_file('sha256', $partPath);
            if ($actualSize !== $meta['size'] || $actualSha !== $meta['sha256']) agentFail('validation', 4, 'Размер или SHA-256 не совпадают с объявленными.');
            $result = projectSshUpload($env, $partPath, rtrim($dir['path'], '/') . '/' . $meta['remote'], $meta['sha256']);
            @unlink($partPath); @unlink($metaPath);
            agentReply('ok', 'ok', 0, 'ok', ['remote' => $meta['remote'], 'sha256' => $result['sha256'], 'bytes' => $result['bytes']], $cmd);
        case 'upload_abort':
            [$meta, $partPath, $metaPath] = agentUploadLoad($agentName, $req['upload_id'] ?? null);
            @unlink($partPath); @unlink($metaPath);
            agentReply('ok', 'ok', 0, 'ok', ['aborted' => true], $cmd);
    }
    agentFail('validation', 4, 'Неизвестная команда.');
} catch (AgentApiError $e) {
    agentReply('error', $e->apiCode, $e->exitCode, $e->getMessage(), $e->data, is_string($cmd) ? $cmd : 'invalid');
} catch (Throwable $e) {
    agentReply('error', 'remote', 6, substr(opsRedact($e->getMessage()), 0, 500), [], is_string($cmd) ? $cmd : 'invalid');
}
