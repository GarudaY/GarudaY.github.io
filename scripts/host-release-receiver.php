<?php
/** Public entrypoint. Installation inserts only the fixed, non-webroot worker path. */
declare(strict_types=1);

const SNB_RELEASE_HOME = '__PRIVATE_SNB_RELEASE_HOME__';
const SNB_RELEASE_MAX = 90000000;

ini_set('display_errors', '0');
header('Cache-Control: no-store');
header('X-Robots-Tag: noindex, nofollow');
header('Content-Type: application/json');
header('X-Content-Type-Options: nosniff');

function snb_delivery_reply(int $status, string $result): never {
    http_response_code($status);
    echo json_encode(['status' => $result], JSON_THROW_ON_ERROR);
    exit;
}

$length = $_SERVER['CONTENT_LENGTH'] ?? '';
$digest = $_SERVER['HTTP_X_SNB_ARCHIVE_SHA256'] ?? '';
$token = $_SERVER['HTTP_X_SNB_ACTIONS_IDENTITY'] ?? '';
$mode = $_SERVER['HTTP_X_SNB_RELEASE_MODE'] ?? 'prod';
if (($_SERVER['REQUEST_METHOD'] ?? '') !== 'POST' || ($_SERVER['HTTPS'] ?? '') !== 'on'
    || ($_SERVER['CONTENT_TYPE'] ?? '') !== 'application/zip' || !is_string($length) || !ctype_digit($length)
    || (int)$length < 1 || (int)$length > SNB_RELEASE_MAX
    || !is_string($digest) || !preg_match('/\A[a-f0-9]{64}\z/', $digest) || !is_string($token) || $token === ''
    || !in_array($mode, ['prod', 'prod-check'], true)) {
    snb_delivery_reply(404, 'not found');
}

$private = realpath(SNB_RELEASE_HOME);
$public = realpath(__DIR__);
if ($private === false || $public === false || $private === $public || str_starts_with($private, $public . '/')
    || str_starts_with($public, $private . '/')) {
    snb_delivery_reply(404, 'not found');
}
$settings = @file_get_contents($private . '/host.json', false, null, 0, 4096);
$config = $settings === false ? null : json_decode($settings, true);
if ((($config['enabled'] ?? null) !== true && $mode !== 'prod-check') || ($config['origin'] ?? null) !== 'https://sonnenblume-mg.com'
    || realpath($config['webroot'] ?? '') !== $public) {
    snb_delivery_reply(404, 'not found');
}

require $private . '/host-release-auth.php';
umask(0077);
try {
    snb_github_identity($token, $digest, $mode, fn() => snb_github_keys($private));
} catch (Throwable $untrusted) {
    snb_delivery_reply(404, 'not found');
}

$lock = @fopen($private . '/ingress.lock', 'c+b');
if ($lock === false || !flock($lock, LOCK_EX | LOCK_NB)) snb_delivery_reply(409, 'another update is running');
$temp = null;
$sealed = null;
$status = ['status' => 500, 'message' => 'delivery failed'];
try {
    $inbox = realpath($private . '/inbox');
    if ($inbox !== $private . '/inbox') throw new RuntimeException('Invalid intake path');
    $temp = $inbox . '/' . bin2hex(random_bytes(12)) . '.part';
    $body = fopen('php://input', 'rb');
    $target = fopen($temp, 'xb');
    if ($body === false || $target === false) throw new RuntimeException('Cannot initialize artifact intake');
    try {
        $size = stream_copy_to_stream($body, $target, SNB_RELEASE_MAX + 1);
    } finally {
        fclose($target);
        fclose($body);
    }
    if ($size !== (int)$length || !hash_equals($digest, hash_file('sha256', $temp))) {
        $status = ['status' => 422, 'message' => 'archive did not verify'];
    } else {
        $sealed = $inbox . '/' . $digest . '.zip';
        if (!rename($temp, $sealed)) throw new RuntimeException('Cannot seal artifact');
        $temp = null;
        $log = $private . '/last-attempt.log';
        // The only request-derived argument is a verified 64-character hexadecimal digest.
        // No uploaded files are executed; PHP starts only the separately installed worker.
        $process = proc_open(['/usr/bin/python3', '-B', $private . '/host-release-worker.py', $digest, $mode], [
            0 => ['file', '/dev/null', 'r'], 1 => ['file', $log, 'wb'], 2 => ['file', $log . '.error', 'wb'],
        ], $pipes, $private);
        if (!is_resource($process) || proc_close($process) !== 0) throw new RuntimeException('Host rejected artifact');
        $status = ['status' => 200, 'message' => 'verified'];
    }
} catch (Throwable $failure) {
    // Keep diagnostics on the server. No data, private files or paths in the HTTP response.
    error_log('SONNENBLUME automatic delivery failed: ' . get_class($failure));
} finally {
    if ($temp !== null && is_file($temp)) unlink($temp);
    if ($sealed !== null && is_file($sealed)) unlink($sealed);
    fclose($lock);
}
snb_delivery_reply($status['status'], $status['message']);
