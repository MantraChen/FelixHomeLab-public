$ErrorActionPreference='Stop'
$dir=Join-Path $env:LOCALAPPDATA 'X99Guard'
$jobs=@('X99 Guard - Weekly Drill','X99 Guard - Observe')
foreach ($name in $jobs) {
    if (Get-ScheduledTask -TaskName $name -ErrorAction SilentlyContinue) {throw "Already exists: $name"}
}
if (Test-Path $dir) {throw 'Guard directory already exists'}
New-Item $dir -ItemType Directory | Out-Null
foreach ($script in 'watch.ps1','drill.ps1','inventory.py') {Copy-Item (Join-Path $PSScriptRoot $script) $dir}
$settings=New-ScheduledTaskSettingsSet -StartWhenAvailable -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -MultipleInstances IgnoreNew -ExecutionTimeLimit (New-TimeSpan -Minutes 25) -RestartInterval (New-TimeSpan -Minutes 30) -RestartCount 2
$ps=Join-Path $env:WINDIR 'System32\WindowsPowerShell\v1.0\powershell.exe'
$cmd='-NoProfile -NonInteractive -WindowStyle Hidden -ExecutionPolicy RemoteSigned -File "'+(Join-Path $dir 'watch.ps1')+'"'
$weekly=New-ScheduledTaskTrigger -Weekly -DaysOfWeek Sunday -At '13:00'
$poll=New-ScheduledTaskTrigger -Once -At (Get-Date).AddMinutes(5) -RepetitionInterval (New-TimeSpan -Minutes 10)
$logon=New-ScheduledTaskTrigger -AtLogOn -User ([Security.Principal.WindowsIdentity]::GetCurrent().Name)
Register-ScheduledTask -TaskName $jobs[0] -Action (New-ScheduledTaskAction -Execute $ps -Argument "$cmd -Rehearse") -Trigger $weekly -Settings $settings
Register-ScheduledTask -TaskName $jobs[1] -Action (New-ScheduledTaskAction -Execute $ps -Argument $cmd) -Trigger @($poll,$logon) -Settings $settings
