#r "System.Management"
$gitDir = "C:\Users\ejdea\OneDrive\Documents\GitHub"
$process = New-Object System.Diagnostics.Process
$process.StartInfo.FileName = "git"
$process.StartInfo.Arguments = "pull origin fix/mutation-probe-cleanup-race"
$process.StartInfo.WorkingDirectory = $gitDir
$process.StartInfo.RedirectStandardOutput = $true
$process.StartInfo.RedirectStandardError = $true
$process.StartInfo.UseShellExecute = $false
$process.Start() | Out-Null
$output = $process.StandardOutput.ReadToEnd()
$error = $process.StandardError.ReadToEnd()
$process.WaitForExit()
Write-Output "STDOUT: $output"
Write-Output "STDERR: $error"
Write-Output "Exit code: $($process.ExitCode)"