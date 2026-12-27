[CmdletBinding()]
param(
    [Parameter(Mandatory)]
    [ValidatePattern('\A[0-9]{8}T[0-9]{6}Z\z')]
    [string]$Stamp,
    [string]$RecoveryDirectory = (Join-Path $env:LOCALAPPDATA 'X99Backup/recovery'),
    [string]$RecoveryKeyName = 'X99 Backup Recovery'
)

$ErrorActionPreference = 'Stop'
$cng = [Security.Cryptography.CngKey]::Open($RecoveryKeyName)
$rsa = [Security.Cryptography.RSACng]::new($cng)

try {
    $line = ssh -o BatchMode=yes -o StrictHostKeyChecking=yes -o ConnectTimeout=8 x99 python3 -I .local/libexec/x99-backups/backup-x99-sqlite.py wrapped-key $Stamp
    if ($LASTEXITCODE -ne 0) { throw 'X99 could not encrypt the recovery key for this PC.' }
    $ciphertext = [Convert]::FromBase64String([string]$line)
    $padding = [Security.Cryptography.RSAEncryptionPadding]::OaepSHA256
    $plaintext = $rsa.Decrypt($ciphertext, $padding)
    try {
        if ($plaintext.Length -ne 45 -or $plaintext[44] -ne 10 -or $plaintext[43] -ne 61) {
            throw 'The encrypted recovery record failed its format check.'
        }
        $recovery = [IO.Directory]::CreateDirectory($RecoveryDirectory)
        $record = Join-Path $recovery.FullName "$Stamp.oaep"
        if (Test-Path -LiteralPath $record) {
            $previous = Get-Item -LiteralPath $record
            if ($previous.Length -ne $ciphertext.Length -or ($previous.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
                throw 'The existing recovery record is invalid.'
            }
            $priorKey = $rsa.Decrypt([IO.File]::ReadAllBytes($record), $padding)
            try {
                if ($priorKey.Length -ne $plaintext.Length) { throw 'The existing recovery record is invalid.' }
                $difference = 0
                for ($index = 0; $index -lt $plaintext.Length; $index++) {
                    $difference = $difference -bor ($priorKey[$index] -bxor $plaintext[$index])
                }
                if ($difference -ne 0) { throw 'The existing recovery record does not match the archive key.' }
            } finally {
                [Array]::Clear($priorKey, 0, $priorKey.Length)
            }
        } else {
            $partial = Join-Path $recovery.FullName (".$Stamp-" + [Guid]::NewGuid().ToString('N') + '.partial')
            try {
                [IO.File]::WriteAllBytes($partial, $ciphertext)
                [IO.File]::Move($partial, $record)
            } finally {
                if (Test-Path -LiteralPath $partial) { Remove-Item -LiteralPath $partial }
            }
        }
    } finally {
        [Array]::Clear($plaintext, 0, $plaintext.Length)
    }
} finally {
    $rsa.Dispose()
    $cng.Dispose()
}
