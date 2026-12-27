# Run with PowerShell 7 on Windows. SSH and SCP are fixtures, CNG is real.
$ErrorActionPreference = 'Stop'
$scratch = [IO.Directory]::CreateTempSubdirectory('x99-backup-test-').FullName
$destination = [IO.Directory]::CreateDirectory((Join-Path $scratch 'received')).FullName
$recovery = Join-Path $scratch 'recovery'
$keyName = 'X99 Backup Fixture ' + [Guid]::NewGuid().ToString('N')
$key = $null
$rsa = $null
$stamp = '20261124T001700Z'
$archiveName = "$stamp.tar.gz.gpg"
$source = Join-Path $scratch $archiveName
$sync = Join-Path $PSScriptRoot 'sync-x99-backups.ps1'
$fixture = @{
    offline = $true
    failAck = $false
    badReceipt = $false
    includeMissing = $false
    queued = $true
    transfers = 0
    acknowledged = 0
    stamp = $stamp
    archiveName = $archiveName
    source = $source
}
$settings = @{
    DestinationDirectory = $destination
    RecoveryDirectory = $recovery
    RecoveryKeyName = $keyName
}

function Assert-True($condition, [string]$message) {
    if (-not $condition) { throw $message }
}

function Expect-Failure([scriptblock]$action, [string]$pattern) {
    try { & $action | Out-Null }
    catch {
        if ($_.Exception.Message -match $pattern) { return }
        throw
    }
    throw "Expected a failure matching $pattern"
}

function ssh {
    Set-Variable -Name LASTEXITCODE -Value 0 -Scope 1
    Assert-True ('StrictHostKeyChecking=yes' -in $args) 'SSH must pin the host key.'
    if ($fixture.offline) { Set-Variable -Name LASTEXITCODE -Value 1 -Scope 1; return }
    if ($args[-1] -eq 'queue') {
        if ($fixture.includeMissing) { '20261123T001700Z.tar.gz.gpg' }
        if ($fixture.queued) { $fixture.archiveName }
    } elseif ("$($args[-1])" -like '*cat --*') {
        if ("$($args[-1])" -like '*20261123T001700Z*') {
            Set-Variable -Name LASTEXITCODE -Value 1 -Scope 1
            return
        }
        @{
            archive_bytes = (Get-Item -LiteralPath $fixture.source).Length
            archive_sha256 = if ($fixture.badReceipt) { 'f' * 64 } else { $fixture.digest }
        } | ConvertTo-Json -Compress
    } elseif ($args[-2] -eq 'wrapped-key') {
        [Convert]::ToBase64String($fixture.rsa.Encrypt($fixture.plaintext, [Security.Cryptography.RSAEncryptionPadding]::OaepSHA256))
    } elseif ($args[-3] -eq 'acknowledge') {
        Assert-True ($args[-2] -eq $fixture.stamp -and $args[-1] -eq $fixture.digest) 'Unexpected acknowledgement.'
        if ($fixture.failAck) { Set-Variable -Name LASTEXITCODE -Value 1 -Scope 1; return }
        $fixture.acknowledged++
        $fixture.queued = $false
    } else {
        throw 'Unexpected fixture SSH command'
    }
}

function scp {
    Assert-True ('StrictHostKeyChecking=yes' -in $args) 'SCP must pin the host key.'
    Assert-True ($args[-2].EndsWith($fixture.archiveName)) 'Unexpected fixture SCP path.'
    Copy-Item -LiteralPath $fixture.source -Destination $args[-1]
    $fixture.transfers++
    Set-Variable -Name LASTEXITCODE -Value 0 -Scope 1
}

try {
    Set-Content -LiteralPath $source -Value 'sample archive fixture' -Encoding ascii
    $digest = (Get-FileHash -LiteralPath $source).Hash.ToLowerInvariant()
    $fixture.digest = $digest
    $fixture.plaintext = [Text.Encoding]::ASCII.GetBytes([Convert]::ToBase64String([byte[]]::new(32)) + [char]10)
    $key = [Security.Cryptography.CngKey]::Create([Security.Cryptography.CngAlgorithm]::Rsa, $keyName)
    $rsa = [Security.Cryptography.RSACng]::new($key)
    $fixture.rsa = $rsa
    Expect-Failure { & $sync @settings } 'unavailable'
    Assert-True (@(Get-ChildItem -LiteralPath $destination -Force).Count -eq 0) 'Offline run published an archive.'

    $fixture.offline = $false
    $fixture.badReceipt = $true
    Expect-Failure { & $sync @settings } 'SHA-256'
    Assert-True (@(Get-ChildItem -LiteralPath $destination -Force).Count -eq 0) 'Bad receipt left a published or partial archive.'

    $fixture.badReceipt = $false
    $fixture.failAck = $true
    Expect-Failure { & $sync @settings } 'Could not acknowledge'
    $record = Join-Path $recovery "$stamp.oaep"
    [byte[]]$valid = [IO.File]::ReadAllBytes($record)
    $wrongKey = [Text.Encoding]::ASCII.GetBytes([Convert]::ToBase64String([byte[]](1..32)) + [char]10)
    [IO.File]::WriteAllBytes($record, $rsa.Encrypt($wrongKey, [Security.Cryptography.RSAEncryptionPadding]::OaepSHA256))
    $fixture.failAck = $false
    Expect-Failure { & $sync @settings } 'does not match the archive key'
    Assert-True ($fixture.acknowledged -eq 0) 'A wrong CNG recovery record was confirmed.'
    [IO.File]::WriteAllBytes($record, $valid)
    $fixture.includeMissing = $true
    Expect-Failure { & $sync @settings } 'Could not read the verified X99 archive'
    $fixture.includeMissing = $false
    & $sync @settings
    Assert-True ($fixture.transfers -eq 2 -and $fixture.acknowledged -eq 1) 'Retry did not reuse the verified local archive.'

    $retention = [IO.Directory]::CreateDirectory((Join-Path $scratch 'retention')).FullName
    $now = [DateTime]::UtcNow
    function New-RetentionFixture($hours, $hash) {
        $date = $now.AddHours(-$hours).ToString("yyyyMMdd'T'HHmmss'Z'")
        $folder = [IO.Directory]::CreateDirectory((Join-Path $retention "x99-$date")).FullName
        $archive = Join-Path $folder "$date.tar.gz.gpg"
        Copy-Item -LiteralPath $source -Destination $archive
        @{ archive = "$date.tar.gz.gpg"; bytes = (Get-Item -LiteralPath $archive).Length; sha256 = $hash } |
            ConvertTo-Json | Set-Content -LiteralPath (Join-Path $folder 'verification.json')
        $folder
    }
    $folders = foreach ($hours in 1, 73, 80, 96, 120) {
        $hash = if ($hours -eq 120) { 'f' * 64 } else { $digest }
        New-RetentionFixture $hours $hash
    }
    & $sync -DestinationDirectory $retention -Cleanup
    Assert-True (-not (Test-Path -LiteralPath $folders[3])) 'Expired fourth verified copy was kept.'
    foreach ($index in 0, 1, 2, 4) {
        Assert-True (Test-Path -LiteralPath $folders[$index]) 'Retention removed a protected or unverified copy.'
    }
    $recent = foreach ($hours in 24, 36, 48, 71) { New-RetentionFixture $hours $digest }
    & $sync -DestinationDirectory $retention -Cleanup
    foreach ($folder in $recent) {
        Assert-True (Test-Path -LiteralPath $folder) 'Retention removed a copy inside the 72-hour window.'
    }
    Assert-True (-not (Test-Path -LiteralPath $folders[1])) 'Retention kept an expired copy outside the floor.'
    'Windows offline retry, checksum, CNG recovery and retention passed.'
} finally {
    if ($rsa) { $rsa.Dispose() }
    if ($key) { $key.Delete(); $key.Dispose() }
    [IO.Directory]::Delete($scratch, $true)
}
