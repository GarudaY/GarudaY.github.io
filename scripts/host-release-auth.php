<?php
/** Validate a GitHub Actions identity token without storing a GitHub or FTP password. */
declare(strict_types=1);

const SNB_GH_ISSUER = 'https://token.actions.githubusercontent.com';
const SNB_GH_WORKFLOW = 'GarudaY/GarudaY.github.io/.github/workflows/production-cms-automatic.yml@refs/heads/source';
const SNB_GH_REHEARSAL = 'GarudaY/GarudaY.github.io/.github/workflows/production-cms-automatic.yml@refs/heads/codex/autopublish-staging';
const SNB_GH_REPOSITORY_ID = '1306936216';

function snb_github_decode(string $value): string {
    if ($value === '' || !preg_match('/\A[A-Za-z0-9_-]+\z/', $value)) {
        throw new RuntimeException('Invalid identity encoding');
    }
    $bytes = base64_decode(strtr($value, '-_', '+/'), true);
    if ($bytes === false || rtrim(strtr(base64_encode($bytes), '+/', '-_'), '=') !== $value) {
        throw new RuntimeException('Invalid identity encoding');
    }
    return $bytes;
}

function snb_github_der(int $tag, string $value): string {
    $length = strlen($value);
    if ($length < 128) {
        return chr($tag) . chr($length) . $value;
    }
    $encoded = ltrim(pack('N', $length), "\0");
    return chr($tag) . chr(0x80 | strlen($encoded)) . $encoded . $value;
}

function snb_github_signing_key(array $jwk): string {
    if (($jwk['kty'] ?? null) !== 'RSA' || ($jwk['alg'] ?? null) !== 'RS256') {
        throw new RuntimeException('Unexpected signing algorithm');
    }
    $modulus = snb_github_decode($jwk['n'] ?? '');
    $exponent = snb_github_decode($jwk['e'] ?? '');
    if (strlen($modulus) < 256 || strlen($modulus) > 512 || $exponent !== "\x01\x00\x01") {
        throw new RuntimeException('Unexpected RSA parameters');
    }
    $integer = static function (string $value): string {
        return snb_github_der(0x02, (ord($value[0]) >= 128 ? "\0" : '') . $value);
    };
    $rsa = snb_github_der(0x30, $integer($modulus) . $integer($exponent));
    $identifier = hex2bin('300d06092a864886f70d0101010500');
    $key = snb_github_der(0x30, $identifier . snb_github_der(0x03, "\0" . $rsa));
    return "-----BEGIN PUBLIC KEY-----\n" . chunk_split(base64_encode($key), 64, "\n") . "-----END PUBLIC KEY-----\n";
}

function snb_github_identity(string $token, string $digest, string $env, callable $keys, ?int $now = null): void {
    if (strlen($token) > 8192 || !preg_match('/\A[a-f0-9]{64}\z/', $digest) || !in_array($env, ['stage', 'prod', 'prod-check'], true)) {
        throw new RuntimeException('Invalid publication identity');
    }
    $segments = explode('.', $token);
    if (count($segments) !== 3) {
        throw new RuntimeException('Invalid JWT');
    }
    [$encodedHeader, $encodedClaims, $encodedSignature] = $segments;
    $header = json_decode(snb_github_decode($encodedHeader), true, 12, JSON_THROW_ON_ERROR);
    $claims = json_decode(snb_github_decode($encodedClaims), true, 12, JSON_THROW_ON_ERROR);
    $keyId = $header['kid'] ?? null;
    if (($header['alg'] ?? null) !== 'RS256' || !is_string($keyId) || !preg_match('/\A[A-Za-z0-9_-]{1,120}\z/', $keyId)) {
        throw new RuntimeException('Invalid signing key reference');
    }
    $event = $env === 'prod' ? ['schedule'] : ['workflow_dispatch', 'push'];
    $fixed = [
        'iss' => SNB_GH_ISSUER, 'aud' => "snb-content:$env:$digest",
        'repository' => 'GarudaY/GarudaY.github.io', 'repository_id' => SNB_GH_REPOSITORY_ID,
        'workflow_ref' => $env !== 'stage' ? SNB_GH_WORKFLOW : SNB_GH_REHEARSAL,
        'ref' => $env !== 'stage' ? 'refs/heads/source' : 'refs/heads/codex/autopublish-staging',
        'runner_environment' => 'github-hosted',
    ];
    foreach ($fixed as $name => $expected) {
        if (($claims[$name] ?? null) !== $expected) {
            throw new RuntimeException('Identity is outside the release policy');
        }
    }
    $time = $now ?? time();
    if (!in_array($claims['event_name'] ?? null, $event, true)
        || !is_int($claims['iat'] ?? null) || !is_int($claims['nbf'] ?? null) || !is_int($claims['exp'] ?? null)
        || $claims['iat'] < $time - 300 || $claims['iat'] > $time + 30
        || $claims['nbf'] > $time + 30 || $claims['exp'] <= $time || $claims['exp'] > $claims['iat'] + 600) {
        throw new RuntimeException('Unusable identity time or trigger');
    }
    $signature = snb_github_decode($encodedSignature);
    foreach ($keys() as $jwk) {
        if (($jwk['kid'] ?? null) !== $keyId) continue;
        if (openssl_verify($encodedHeader . '.' . $encodedClaims, $signature, snb_github_signing_key($jwk), OPENSSL_ALGO_SHA256) === 1) {
            return;
        }
        break;
    }
    throw new RuntimeException('Identity verification failed');
}

function snb_github_keys(string $private): array {
    $file = $private . '/keys.json';
    $handle = fopen($file, 'c+b');
    if ($handle === false || !flock($handle, LOCK_EX)) {
        throw new RuntimeException('Signing keys are unavailable');
    }
    try {
        $stat = fstat($handle);
        $saved = stream_get_contents($handle, 32769);
        if ($stat !== false && $saved && time() - $stat['mtime'] < 300) {
            $cached = json_decode($saved, true, 12);
            if (is_array($cached['keys'] ?? null)) return $cached['keys'];
        }
        $context = stream_context_create(['http' => [
            'timeout' => 6, 'max_redirects' => 0, 'follow_location' => false,
            'header' => "Accept: application/json\r\nUser-Agent: SONNENBLUME-content-verifier/1\r\n",
        ]]);
        $response = file_get_contents(SNB_GH_ISSUER . '/.well-known/jwks', false, $context, 0, 32769);
        if ($response === false || strlen($response) > 32768) throw new RuntimeException('Invalid signing key response');
        $json = json_decode($response, true, 12, JSON_THROW_ON_ERROR);
        if (!is_array($json['keys'] ?? null) || count($json['keys']) > 30) throw new RuntimeException('Invalid signing keys');
        rewind($handle);
        ftruncate($handle, 0);
        if (fwrite($handle, $response) !== strlen($response)) throw new RuntimeException('Signing key cache unavailable');
        fflush($handle);
        return $json['keys'];
    } finally {
        fclose($handle);
    }
}
