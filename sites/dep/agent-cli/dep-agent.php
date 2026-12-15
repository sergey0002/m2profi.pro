#!/usr/bin/env php
<?php
// Lightweight agent client for the dep panel agent API (see sites/dep/.doc/07-agent-cli-api.md).
// One JSON request over SSH (forced command on the panel) to control/agent_api.php.
if (PHP_SAPI !== 'cli') exit(2);
ini_set('display_errors', '0');

function depAgentConfig() {
    $cfg = [];
    $files = [];
    $home = getenv('HOME');
    if ($home) $files[] = $home . '/.config/dep-agent/config.ini';
    $files[] = __DIR__ . '/dep-agent.env';
    $files[] = getcwd() . '/dep-agent.env';
    foreach ($files as $file) {
        if (!is_file($file)) continue;
        $perms = @fileperms($file);
        if ($perms !== false && ($perms & 077) !== 0) fwrite(STDERR, "warning: $file is readable by group/other; use chmod 600\n");
        foreach ((array)@file($file, FILE_IGNORE_NEW_LINES | FILE_SKIP_EMPTY_LINES) as $line) {
            $line = trim($line);
            if ($line === '' || $line[0] === '#') continue;
            $pair = explode('=', $line, 2);
            if (count($pair) === 2) $cfg[trim($pair[0])] = trim(trim($pair[1]), "\"'");
        }
    }
    foreach (['DEP_PANEL_SSH', 'DEP_PANEL_CMD', 'DEP_AGENT_NAME', 'DEP_AGENT_TOKEN', 'DEP_AGENT_PROJECT', 'DEP_AGENT_LOCAL_API'] as $k) {
        $v = getenv($k);
        if ($v !== false && $v !== '') $cfg[$k] = $v;
    }
    return $cfg;
}

function depAgentCall($cfg, $req) {
    $json = json_encode($req);
    $localApi = $cfg['DEP_AGENT_LOCAL_API'] ?? '';
    if ($localApi !== '') {
        $args = ['php', $localApi];
    } else {
        if (empty($cfg['DEP_PANEL_SSH'])) { fwrite(STDERR, "DEP_PANEL_SSH is not configured\n"); return [6, '', '']; }
        $args = ['ssh', '-T', '-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=yes', '-o', 'ConnectTimeout=8'];
        if (!empty($cfg['DEP_PANEL_CMD'])) $args[] = $cfg['DEP_PANEL_CMD'];
        $args[] = $cfg['DEP_PANEL_SSH'];
    }
    $p = proc_open($args, [['pipe', 'r'], ['pipe', 'w'], ['pipe', 'w']], $pipes);
    if (!is_resource($p)) { fwrite(STDERR, "failed to start transport\n"); return [6, '', '']; }
    fwrite($pipes[0], $json); fclose($pipes[0]);
    $out = stream_get_contents($pipes[1]); fclose($pipes[1]);
    $err = stream_get_contents($pipes[2]); fclose($pipes[2]);
    $rc = proc_close($p);
    if (is_string($err) && $err !== '') fwrite(STDERR, $err);
    return [$rc, is_string($out) ? $out : '', is_string($err) ? $err : ''];
}

function depAgentEmit($out, $human) {
    if (!$human) { echo $out; return; }
    $r = json_decode($out, true);
    if (!is_array($r)) { echo $out; return; }
    echo $r['status'], ': ', ($r['message'] ?? ''), "\n";
    echo json_encode($r['data'] ?? [], JSON_PRETTY_PRINT | JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES), "\n";
}

$cfg = depAgentConfig();
$argv2 = $argv;
array_shift($argv2);
$baseCmd = array_shift($argv2) ?? '';
$opts = [];
foreach ($argv2 as $a) {
    if (strpos($a, '--') === 0) {
        $kv = explode('=', substr($a, 2), 2);
        $opts[$kv[0]] = $kv[1] ?? true;
    }
}
$human = isset($opts['human']);
$known = ['hello', 'targets', 'branches', 'status', 'check', 'preview', 'deploy', 'sync', 'logs', 'upload'];
if (!in_array($baseCmd, $known, true)) {
    fwrite(STDERR, "usage: dep-agent.php <" . implode('|', $known) . "> [--project=P] [--target=T] [--branch=B] [--confirm=TOKEN] [--for=deploy|sync] [--remote=R] [--file=F] [--limit=N] [--human]\n");
    exit(4);
}
if (empty($cfg['DEP_AGENT_NAME']) || empty($cfg['DEP_AGENT_TOKEN'])) {
    fwrite(STDERR, "DEP_AGENT_NAME and DEP_AGENT_TOKEN are required (env or dep-agent.env)\n");
    exit(4);
}
$project = $opts['project'] ?? ($cfg['DEP_AGENT_PROJECT'] ?? '');
if ($baseCmd !== 'hello' && $project === '') {
    fwrite(STDERR, "--project or DEP_AGENT_PROJECT is required\n");
    exit(4);
}
$req = ['v' => 1, 'agent' => $cfg['DEP_AGENT_NAME'], 'token' => $cfg['DEP_AGENT_TOKEN'], 'cmd' => $baseCmd];
if ($project !== '') $req['project'] = $project;
foreach (['target', 'branch', 'confirmation', 'for'] as $k) {
    if (isset($opts[$k]) && is_string($opts[$k])) $req[$k] = $opts[$k];
}
if (isset($opts['limit']) && is_numeric($opts['limit'])) $req['limit'] = (int)$opts['limit'];

if ($baseCmd === 'upload') {
    $file = $opts['file'] ?? '';
    $remote = $opts['remote'] ?? '';
    if (!is_string($file) || !is_file($file) || $remote === '') { fwrite(STDERR, "--file and --remote are required\n"); exit(4); }
    $size = filesize($file); $sha = hash_file('sha256', $file);
    $begin = $req; $begin['cmd'] = 'upload_begin'; $begin['remote'] = $remote; $begin['size'] = $size; $begin['sha256'] = $sha;
    [$rc, $out] = depAgentCall($cfg, $begin);
    $r = json_decode($out, true);
    $uploadId = $r['data']['upload_id'] ?? null;
    if ($rc !== 0 || !is_string($uploadId)) { depAgentEmit($out, $human); exit($rc !== 0 ? $rc : 6); }
    $fh = fopen($file, 'rb'); $offset = 0; $failed = null;
    while (!feof($fh)) {
        $chunk = fread($fh, 524288);
        if ($chunk === false || $chunk === '') break;
        [$crc, $cout] = depAgentCall($cfg, ['v' => 1, 'agent' => $cfg['DEP_AGENT_NAME'], 'token' => $cfg['DEP_AGENT_TOKEN'], 'cmd' => 'upload_chunk', 'project' => $project, 'target' => $req['target'] ?? '', 'upload_id' => $uploadId, 'offset' => $offset, 'data_b64' => base64_encode($chunk)]);
        $cr = json_decode($cout, true);
        if ($crc !== 0 || ($cr['status'] ?? '') !== 'ok') { $failed = [$crc, $cout]; break; }
        $offset += strlen($chunk);
        if ($human) fwrite(STDERR, "sent $offset/$size\n");
    }
    fclose($fh);
    if ($failed !== null) {
        depAgentCall($cfg, ['v' => 1, 'agent' => $cfg['DEP_AGENT_NAME'], 'token' => $cfg['DEP_AGENT_TOKEN'], 'cmd' => 'upload_abort', 'project' => $project, 'target' => $req['target'] ?? '', 'upload_id' => $uploadId]);
        depAgentEmit($failed[1], $human);
        exit($failed[0]);
    }
    [$crc, $cout] = depAgentCall($cfg, ['v' => 1, 'agent' => $cfg['DEP_AGENT_NAME'], 'token' => $cfg['DEP_AGENT_TOKEN'], 'cmd' => 'upload_commit', 'project' => $project, 'target' => $req['target'] ?? '', 'upload_id' => $uploadId]);
    depAgentEmit($cout, $human);
    exit($crc);
}

[$rc, $out] = depAgentCall($cfg, $req);
depAgentEmit($out, $human);
exit($rc);
