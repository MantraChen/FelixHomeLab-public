[CmdletBinding()]
param(
    [string]$DestinationDirectory = $(if ($env:HOMELAB_BACKUP_DIR) { $env:HOMELAB_BACKUP_DIR } else { 'C:\Backups\homelab' }),
    [string]$RecoveryDirectory = (Join-Path $env:LOCALAPPDATA 'X99Backup/recovery'),
    [string]$RecoveryKeyName = 'X99 Backup Recovery',
    [switch]$Cleanup,
    [switch]$WaitForCheckpoint
)

$ErrorActionPreference = 'Stop'
$lease = [Threading.Mutex]::new($false, 'Local\X99BackupReceiver')
$locked = $false
try {
    try { $locked = $lease.WaitOne([TimeSpan]::FromMinutes(30)) }
    catch [Threading.AbandonedMutexException] { $locked = $true }
    if (-not $locked) { throw 'Another X99 backup task is still running.' }
    $destination = Get-Item -LiteralPath $DestinationDirectory
    if ($destination -isnot [IO.DirectoryInfo] -or ($destination.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
        throw 'The backup destination must be a local directory.'
    }
    $sshOptions = @('-o', 'BatchMode=yes', '-o', 'ConnectTimeout=8', '-o', 'StrictHostKeyChecking=yes')

    if ($Cleanup) {
        $cutoff = [DateTime]::UtcNow.AddDays(-3)
        $pattern = '\Ax99-(?<stamp>[0-9]{8}T[0-9]{6}Z)\z'
        $candidates = foreach ($directory in Get-ChildItem -LiteralPath $destination.FullName -Directory) {
            if ($directory.Attributes -band [IO.FileAttributes]::ReparsePoint) { continue }
            if ($directory.Name -notmatch $pattern) { continue }
            $stamp = $Matches.stamp
            $date = [DateTime]::MinValue
            if (-not [DateTime]::TryParseExact($stamp, "yyyyMMdd'T'HHmmss'Z'", [Globalization.CultureInfo]::InvariantCulture,
                    ([Globalization.DateTimeStyles]::AssumeUniversal -bor [Globalization.DateTimeStyles]::AdjustToUniversal), [ref]$date)) { continue }
            $archive = Join-Path $directory.FullName "$stamp.tar.gz.gpg"
            $receiptFile = Join-Path $directory.FullName 'verification.json'
            if (-not (Test-Path -LiteralPath $archive -PathType Leaf) -or -not (Test-Path -LiteralPath $receiptFile -PathType Leaf)) { continue }
            if (@(Get-ChildItem -LiteralPath $directory.FullName -Force).Count -ne 2) { continue }
            try {
                $receipt = Get-Content -Raw -LiteralPath $receiptFile | ConvertFrom-Json
                $file = Get-Item -LiteralPath $archive
                if ($receipt.archive -cne $file.Name -or $receipt.bytes -ne $file.Length -or
                    $receipt.sha256 -notmatch '\A[a-fA-F0-9]{64}\z' -or
                    $receipt.sha256 -ine (Get-FileHash -Algorithm SHA256 -LiteralPath $archive).Hash) { continue }
            } catch { continue }
            [pscustomobject]@{ Path = $directory.FullName; Date = $date; Archive = $archive; Receipt = $receiptFile }
        }
        foreach ($entry in @($candidates | Sort-Object Date -Descending | Select-Object -Skip 3)) {
            if ($entry.Date -ge $cutoff) { continue }
            Remove-Item -LiteralPath $entry.Archive, $entry.Receipt
            [IO.Directory]::Delete($entry.Path)
        }
        return
    }

    $serverHelper = '.local/libexec/x99-backups/backup-x99-sqlite.py'
    if ($WaitForCheckpoint) {
        $deadline = [DateTime]::UtcNow.AddMinutes(45)
        do {
            $sourceState = ssh @sshOptions x99 'systemctl --user show x99-backup-checkpoint.service -p ActiveState --value && systemctl show x99-backup-production.service -p ActiveState --value'
            if ($LASTEXITCODE -ne 0) { throw 'The X99 backup service is unavailable.' }
            if ('activating' -notin $sourceState -and 'active' -notin $sourceState) { break }
            Start-Sleep -Seconds 30
        } while ([DateTime]::UtcNow -lt $deadline)
    }
    $list = ssh @sshOptions x99 python3 -I $serverHelper queue
    if ($LASTEXITCODE -ne 0) { throw 'X99 is unavailable. The next run will retry queued backups.' }

    $failures = [Collections.Generic.List[string]]::new()
    foreach ($archiveName in $list | Sort-Object) {
        try {
            if ($archiveName -notmatch '\A(?<stamp>[0-9]{8}T[0-9]{6}Z)\.tar\.gz\.gpg\z') { throw 'X99 returned an invalid archive name.' }
            $stamp = $Matches.stamp
            $folder = Join-Path $destination.FullName "x99-$stamp"
            if (Test-Path -LiteralPath $folder) {
                if ((Get-Item -LiteralPath $folder).Attributes -band [IO.FileAttributes]::ReparsePoint) {
                    throw "The existing local archive directory $archiveName is a reparse point."
                }
                $file = Get-Item -LiteralPath (Join-Path $folder $archiveName)
                $local = Get-Content -Raw -LiteralPath (Join-Path $folder 'verification.json') | ConvertFrom-Json
                if ($local.archive -cne $archiveName -or $local.bytes -ne $file.Length -or
                    $local.sha256 -ine (Get-FileHash -Algorithm SHA256 -LiteralPath $file.FullName).Hash) {
                    throw "The existing local archive $archiveName did not pass validation."
                }
                $hash = [string]$local.sha256
            } else {
                $result = & (Join-Path $PSScriptRoot 'backup-x99-sqlite.ps1') -ArchiveName $archiveName -DestinationDirectory $destination.FullName
                $hash = [string]$result.sha256
            }
            if ($hash -notmatch '\A[a-fA-F0-9]{64}\z') { throw 'The local receipt has an invalid checksum.' }
            & (Join-Path $PSScriptRoot 'seal-x99-recovery.ps1') -Stamp $stamp `
                -RecoveryDirectory $RecoveryDirectory -RecoveryKeyName $RecoveryKeyName
            ssh @sshOptions x99 python3 -I $serverHelper acknowledge $stamp $hash
            if ($LASTEXITCODE -ne 0) { throw "Could not acknowledge $archiveName; the next run will re-verify it." }
            "Verified and acknowledged $archiveName"
        } catch {
            $failures.Add($_.Exception.Message)
        }
    }
    if ($failures.Count) {
        throw ('X99 backup queue had errors. The next run will retry unacknowledged archives. ' + ($failures -join ' / '))
    }
} finally {
    if ($locked) { $lease.ReleaseMutex() }
    $lease.Dispose()
}
