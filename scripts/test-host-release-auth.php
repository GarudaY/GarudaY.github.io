<?php
declare(strict_types=1);

require __DIR__ . '/host-release-auth.php';

$encode = static fn(string $bytes): string => rtrim(strtr(base64_encode($bytes), '+/', '-_'), '=');
$private = openssl_pkey_new(['private_key_bits' => 2048, 'private_key_type' => OPENSSL_KEYTYPE_RSA]);
if ($private === false) throw new RuntimeException('Cannot initialize isolated test signing key');
$rsa = openssl_pkey_get_details($private)['rsa'];
$keys = static fn(): array => [['kty' => 'RSA', 'alg' => 'RS256', 'kid' => 'test-key', 'n' => $encode($rsa['n']), 'e' => $encode($rsa['e'])]];
$digest = str_repeat('2', 64);
$now = 1796574000;
$header = ['alg' => 'RS256', 'kid' => 'test-key'];
$claims = [
    'iss' => SNB_GH_ISSUER, 'aud' => 'snb-content:prod:' . $digest,
    'repository' => 'GarudaY/GarudaY.github.io', 'repository_id' => SNB_GH_REPOSITORY_ID,
    'ref' => 'refs/heads/source', 'workflow_ref' => SNB_GH_WORKFLOW, 'runner_environment' => 'github-hosted',
    'event_name' => 'schedule', 'iat' => $now - 10, 'nbf' => $now - 11, 'exp' => $now + 180,
];
$sign = static function (array $header, array $claims) use ($encode, $private): string {
    $body = $encode(json_encode($header, JSON_THROW_ON_ERROR)) . '.' . $encode(json_encode($claims, JSON_THROW_ON_ERROR));
    if (!openssl_sign($body, $signature, $private, OPENSSL_ALGO_SHA256)) throw new RuntimeException('Test signing failed');
    return $body . '.' . $encode($signature);
};

snb_github_identity($sign($header, $claims), $digest, 'prod', $keys, $now);
$stage = array_replace($claims, ['aud' => 'snb-content:stage:' . $digest, 'ref' => 'refs/heads/codex/autopublish-staging',
    'workflow_ref' => SNB_GH_REHEARSAL, 'event_name' => 'push']);
snb_github_identity($sign($header, $stage), $digest, 'stage', $keys, $now);
$check = array_replace($claims, ['aud' => 'snb-content:prod-check:' . $digest, 'event_name' => 'push']);
snb_github_identity($sign($header, $check), $digest, 'prod-check', $keys, $now);

$bad = [
    $sign($header, $stage),
    $sign($header, $check),
    $sign($header, array_replace($claims, ['repository_id' => '123'])),
    $sign($header, array_replace($claims, ['runner_environment' => 'self-hosted'])),
    $sign($header, array_replace($claims, ['event_name' => 'pull_request'])),
    $sign($header, array_replace($claims, ['exp' => $now - 1])),
    $sign($header, array_replace($claims, ['aud' => 'snb-content:prod:' . str_repeat('3', 64)])),
    $sign(['alg' => 'none', 'kid' => 'test-key'], $claims),
    substr($sign($header, $claims), 0, -12) . str_repeat('z', 12),
];
foreach ($bad as $token) {
    try {
        snb_github_identity($token, $digest, 'prod', $keys, $now);
    } catch (RuntimeException $error) {
        continue;
    }
    throw new RuntimeException('An invalid identity was accepted');
}
echo 'GitHub token validation: 12 checks passed.';
