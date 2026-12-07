#!/usr/bin/env pwsh
$ErrorActionPreference = 'Stop'
$GitDir = 'C:\Users\ejdea\OneDrive\Documents\GitHub'
Push-Location $GitDir
try {
    git pull origin fix/mutation-probe-cleanup-race
} catch {
    Write-Error "Git pull failed: $_"
} finally {
    Pop-Location
}