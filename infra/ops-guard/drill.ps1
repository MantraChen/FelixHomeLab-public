[CmdletBinding()]
param([string]$ArchiveRoot=$(if ($env:HOMELAB_BACKUP_DIR) { $env:HOMELAB_BACKUP_DIR } else { 'C:\Backups\homelab' }))
$ErrorActionPreference='Stop'
$timer=[Diagnostics.Stopwatch]::StartNew()
$archiveDir=Get-ChildItem -LiteralPath $ArchiveRoot -Directory | Where-Object Name -Match '^x99-\d{8}T\d{6}Z$' | Sort-Object Name -Descending | Select-Object -First 1
if (!$archiveDir) {throw 'No received backup'}
$stamp=$archiveDir.Name.Substring(4)
$name="$stamp.tar.gz.gpg"
$archive=Get-Item -LiteralPath (Join-Path $archiveDir.FullName $name)
$receipt=Get-Content -Raw -LiteralPath (Join-Path $archiveDir.FullName 'verification.json') | ConvertFrom-Json
$hash=(Get-FileHash -LiteralPath $archive.FullName -Algorithm SHA256).Hash.ToLowerInvariant()
if ($receipt.archive -cne $name -or $receipt.bytes -ne $archive.Length -or $hash -ine $receipt.sha256 -or $archive.Length -gt 1GB) {throw 'Invalid or oversized backup'}
$opts=@('-o','BatchMode=yes','-o','StrictHostKeyChecking=yes','-o','ConnectTimeout=10','-o','ServerAliveInterval=20','-o','ServerAliveCountMax=3')
$helper='.local/libexec/x99-backups/backup-x99-sqlite.py'
$pin='c1790a81fb8b89fde7e64af2bce29ddd4aee20bf968994dfac6ab5f97ee1e74f'
$root=ssh @opts x99 "set -e; test x`$(findmnt -n -o FSTYPE /dev/shm) = xtmpfs; grep -E '^MemAvailable:' /proc/meminfo | awk '{exit (`$2<8388608)}'; df -Pk /dev/shm | tail -1 | awk '{exit (`$4<6291456)}'; echo '$pin  $helper' | sha256sum --check --status; mktemp -d /dev/shm/x99-drill.XXXXXXXXXX"
if ($LASTEXITCODE -or $root -isnot [string] -or $root -cnotmatch '\A/dev/shm/x99-drill\.[A-Za-z0-9]{10}\z') {throw 'Cannot stage drill in RAM'}
$key=$rsa=$plain=$null
try {
    scp -q @opts $archive.FullName "x99:$root/archive"
    if ($LASTEXITCODE) {throw 'Upload failed'}
    ssh @opts x99 "echo '$hash  $root/archive' | sha256sum --check --status"
    if ($LASTEXITCODE) {throw 'Remote checksum mismatch'}
    $key=[Security.Cryptography.CngKey]::Open('X99 Backup Recovery')
    $rsa=[Security.Cryptography.RSACng]::new($key)
    $plain=$rsa.Decrypt([IO.File]::ReadAllBytes((Join-Path $env:LOCALAPPDATA "X99Backup\recovery\$stamp.oaep")),[Security.Cryptography.RSAEncryptionPadding]::OaepSHA256)
    if ($plain.Length -ne 45 -or $plain[44] -ne 10) {throw 'Invalid key envelope'}
    $result=[Text.Encoding]::ASCII.GetString($plain,0,44) | ssh @opts x99 "umask 077; export TMPDIR=$root; cd $root && timeout 600 nice -n 15 python3 -I ~/$( $helper ) restore archive"
    if ($LASTEXITCODE) {throw 'Restore test failed'}
    $report=$result | ConvertFrom-Json
    if (!$report.production.panel_databases -or 'exambia' -notin $report.production.postgres_databases -or !$report.additional_files_verified -or $report.production.unavailable_compose_labels -ne 0) {throw 'Production verification incomplete'}
} finally {
    if ($plain) {[Array]::Clear($plain,0,$plain.Length)}
    if ($rsa) {$rsa.Dispose()}
    if ($key) {$key.Dispose()}
    ssh @opts x99 "python3 -I -c 'import shutil,sys; shutil.rmtree(sys.argv[1])' '$root'"
    if ($LASTEXITCODE) {throw 'RAM staging cleanup failed'}
}
[pscustomobject]@{stamp=$stamp;verifiedUTC=[DateTime]::UtcNow.ToString('o');seconds=[int]$timer.Elapsed.TotalSeconds;files=$report.additional_files_verified;sqlite=@($report.database_tables.psobject.Properties.Name).Count;panel=$report.production.panel_databases;compose=$report.production.compose_files;postgresDumpHeaders=@($report.production.postgres_databases).Count} | ConvertTo-Json -Compress
