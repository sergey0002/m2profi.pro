<?php
// Домен сайта для ссылки «Вернуться на сайт»: ?from=... -> cookie em_from -> em-nsk.ru.

if (!function_exists('em_from_site_host_normalize')) {
	function em_from_site_host_normalize($raw)
	{
		if (!is_string($raw) || $raw === '') {
			return null;
		}
		$host = strtolower(trim($raw));
		$host = preg_replace('#^https?://#', '', $host);
		$host = explode('/', $host)[0];
		$host = explode(':', $host)[0];
		return $host === '' ? null : $host;
	}
}

if (!function_exists('em_from_site_host')) {
	function em_from_site_host()
	{
		$allowed = array('em-nsk.ru', 'em-zkpd.ru');
		$default = 'em-nsk.ru';

		$get = isset($_GET['from']) ? em_from_site_host_normalize($_GET['from']) : null;
		if ($get !== null && in_array($get, $allowed, true)) {
			if (!headers_sent()) {
				setcookie('em_from', $get, time() + 30 * 86400, '/');
			}
			$_COOKIE['em_from'] = $get;
			return $get;
		}

		$cookie = isset($_COOKIE['em_from']) ? em_from_site_host_normalize($_COOKIE['em_from']) : null;
		if ($cookie !== null && in_array($cookie, $allowed, true)) {
			return $cookie;
		}

		return $default;
	}
}
