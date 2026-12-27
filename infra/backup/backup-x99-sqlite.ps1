[CmdletBinding()]
param(
    [Parameter(Mandatory)]
    [ValidatePattern('\A[0-9]{8}T[0-9]{6}Z\.tar\.gz\.gpg\z')]
    [string]$ArchiveName,

    [Parameter(Mandatory)]
    [string]$DestinationDirectory
)

$ErrorActionPreference = 'Stop'
Import-Module (Join-Path $PSScriptRoot 'backup-x99-verification.psm1')
$destination = Get-Item -LiteralPath $DestinationDirectory
if ($destination -isnot [IO.DirectoryInfo]) {
    throw 'The backup destination must be an existing directory.'
}

$stamp = $ArchiveName.Substring(0, 16)
$archiveDirectory = Join-Path $destination.FullName "x99-$stamp"
if (Test-Path -LiteralPath $archiveDirectory) {
    throw "A backup with this timestamp already exists at $archiveDirectory."
}

# Read only the verified archive and its source receipt.
$sourceDirectory = '.local/state/x99-precutover'
$sourceArchive = "$sourceDirectory/$ArchiveName"
$sourceReceipt = "$sourceDirectory/$stamp.verification.json"
$sshOptions = @('-o', 'BatchMode=yes', '-o', 'ConnectTimeout=10', '-o', 'StrictHostKeyChecking=yes')
$receiptJson = ssh @sshOptions x99 "test ! -L '$sourceDirectory' && test -f '$sourceArchive' && test ! -L '$sourceArchive' && test -f '$sourceReceipt' && test ! -L '$sourceReceipt' && cat -- '$sourceReceipt'"
if ($LASTEXITCODE -ne 0) {
    throw 'Could not read the verified X99 archive and its receipt.'
}
$source = $receiptJson | ConvertFrom-Json
$expectedHash = [string]$source.archive_sha256
$expectedBytes = [long]0
if ($expectedHash -notmatch '\A[0-9A-Fa-f]{64}\z' -or
    -not [long]::TryParse([string]$source.archive_bytes, [ref]$expectedBytes) -or $expectedBytes -le 0) {
    throw 'The X99 receipt has an invalid SHA-256 or archive size.'
}

$staging = Join-Path $destination.FullName (".x99-$stamp-$([Guid]::NewGuid().ToString('N')).partial")
$partialArchive = Join-Path $staging $ArchiveName
$localReceipt = Join-Path $staging 'verification.json'
[IO.Directory]::CreateDirectory($staging) | Out-Null
try {
    scp -q @sshOptions "x99:$sourceArchive" $partialArchive
    if ($LASTEXITCODE -ne 0) { throw 'Encrypted archive transfer failed.' }
    Publish-X99VerifiedArchive -Archive (Get-Item -LiteralPath $partialArchive) `
        -ExpectedBytes $expectedBytes -ExpectedHash $expectedHash -DestinationPath $archiveDirectory
}
finally {
    if (Test-Path -LiteralPath $staging -PathType Container) {
        Remove-Item -LiteralPath $partialArchive, $localReceipt -ErrorAction SilentlyContinue
        if (-not (Get-ChildItem -LiteralPath $staging -Force)) {
            [IO.Directory]::Delete($staging)
        }
    }
}
