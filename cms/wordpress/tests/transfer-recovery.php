<?php
// Loaded after transfer.php inside isolated WordPress, with no live credentials.
try {
    $now = strtotime('2026-12-05T10:00:00Z');
    $summary = [
        'schema' => 1, 'completedAt' => '2026-12-05T09:00:00Z', 'files' => 8,
        'database' => 'database-2026-12-05.sql.gz', 'databaseSha256' => str_repeat('a', 64), 'databaseTables' => 61,
    ];
    $proof = [
        'verifiedAt' => '2026-12-05T09:10:00Z', 'sourceDatabase' => $summary['database'], 'sha256' => $summary['databaseSha256'],
        'tablesRestored' => 61, 'tablesPassedCheck' => 61, 'nonemptyCoreTables' => 5, 'canonicalOptionsMatched' => 2,
        'isolation' => 'private Windows named pipe, TCP and events disabled', 'serverStopped' => true,
        'applicationRun' => false, 'mailSent' => false,
    ];
    Sonnenblume_Initial_Transfer::check_recovery($summary, $proof, $now);
    $failures = 0;
    foreach ([
        [$summary, $proof, $now + 2 * DAY_IN_SECONDS],
        [$summary, array_replace($proof, ['sha256' => str_repeat('b', 64)]), $now],
        [$summary, array_replace($proof, ['tablesPassedCheck' => 60]), $now],
        [$summary, array_replace($proof, ['mailSent' => true]), $now],
        [$summary, array_replace($proof, ['verifiedAt' => '2026-12-05T08:30:00Z']), $now],
    ] as [$backup, $receipt, $time]) {
        try {
            Sonnenblume_Initial_Transfer::check_recovery($backup, $receipt, $time);
        } catch (Sonnenblume_Transfer_Error) {
            $failures++;
        }
    }
    if ($failures !== 5) throw new RuntimeException('Invalid transfer recovery receipt was accepted');
    echo wp_json_encode(['checks' => 1 + $failures]);
} catch (Throwable $failure) {
    echo wp_json_encode(['error' => $failure->getMessage()]);
}
