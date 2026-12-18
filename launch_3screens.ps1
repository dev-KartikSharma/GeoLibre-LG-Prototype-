<#
.SYNOPSIS
  Launch a synchronized multi-screen GeoLibre-LG CesiumJS prototype on Windows.
  Reads screen layout from GET /rig.json (falling back to local rig.json), supporting
  both 3-screen (lg3, lg1, lg2) and 5-screen (lg4, lg5, lg1, lg2, lg3) layouts.

.PARAMETER BaseUrl
  Base HTTP URL of the GeoLibre-LG sync hub (default: http://127.0.0.1:8080).

.PARAMETER Preset
  Optional rig preset override passed via RIG_PRESET when auto-starting server.js (e.g. "3screen" or "5screen").

.PARAMETER CornerUI
  When set, launches the leftmost screen with maponly=0 so the GeoLibre corner UI is visible.

.PARAMETER Hud
  When set, appends hud=1 to all viewer URLs to display the synchronized telemetry / frame counter HUD.

.PARAMETER IncludeController
  When set, also launches legacy controller.html below the viewer windows. Off by default.
#>

param(
  [string]$BaseUrl = "http://127.0.0.1:8080",
  [string]$Preset = "",
  [switch]$CornerUI,
  [switch]$Hud,
  [switch]$IncludeController
)

$ErrorActionPreference = "Stop"
$Token = if ($env:LG_PAIRING_TOKEN) { $env:LG_PAIRING_TOKEN } else { "lg-poc-2027" }

function Find-Browser {
  $candidates = @(
    "$env:ProgramFiles\Google\Chrome\Application\chrome.exe",
    "${env:ProgramFiles(x86)}\Google\Chrome\Application\chrome.exe",
    "$env:LocalAppData\Google\Chrome\Application\chrome.exe",
    "$env:ProgramFiles(x86)\Microsoft\Edge\Application\msedge.exe",
    "$env:ProgramFiles\Microsoft\Edge\Application\msedge.exe"
  )
  foreach ($p in $candidates) {
    if (Test-Path $p) { return $p }
  }
  throw "Neither Chrome nor Edge was found."
}

function Load-RigConfig {
  param([string]$Url, [string]$FallbackPath)

  try {
    $resp = Invoke-WebRequest -Uri "$Url/rig.json" -TimeoutSec 2 -UseBasicParsing
    if ($resp.StatusCode -eq 200 -and $resp.Content) {
      return ($resp.Content | ConvertFrom-Json)
    }
  } catch { }

  if (Test-Path $FallbackPath) {
    return (Get-Content -Raw -Path $FallbackPath | ConvertFrom-Json)
  }

  # Final fallback: default 3-screen curved layout
  return [PSCustomObject]@{
    rigId   = "lg-geolibre-local-01"
    preset  = "3screen"
    mode    = "curved"
    screens = [PSCustomObject]@{
      lg3 = [PSCustomObject]@{ index = -1; yawOffsetDeg = -36.5; xOffset = -1 }
      lg1 = [PSCustomObject]@{ index = 0;  yawOffsetDeg = 0;     xOffset = 0  }
      lg2 = [PSCustomObject]@{ index = 1;  yawOffsetDeg = 36.5;  xOffset = 1  }
    }
  }
}

$Browser = Find-Browser

# Start server.js in background if /health is not responding
$serverRunning = $false
try {
  $resp = Invoke-WebRequest -Uri "$BaseUrl/health" -TimeoutSec 2 -UseBasicParsing
  if ($resp.StatusCode -eq 200) { $serverRunning = $true }
} catch { }

if (-not $serverRunning) {
  Write-Host "Starting GeoLibre-LG sync hub on $BaseUrl ..."
  $prevPreset = $env:RIG_PRESET
  if ($Preset) { $env:RIG_PRESET = $Preset }
  try {
    Start-Process -FilePath "node" -ArgumentList "server.js" -WorkingDirectory $PSScriptRoot -WindowStyle Minimized
  } finally {
    if ($Preset) {
      if ($null -eq $prevPreset) { Remove-Item Env:RIG_PRESET -ErrorAction SilentlyContinue }
      else { $env:RIG_PRESET = $prevPreset }
    }
  }

  # Wait up to 5 seconds for /health
  for ($i = 0; $i -lt 10; $i++) {
    Start-Sleep -Milliseconds 500
    try {
      $resp = Invoke-WebRequest -Uri "$BaseUrl/health" -TimeoutSec 1 -UseBasicParsing
      if ($resp.StatusCode -eq 200) { $serverRunning = $true; break }
    } catch { }
  }
}

$rigPath = Join-Path $PSScriptRoot "rig.json"
$rig = Load-RigConfig -Url $BaseUrl -FallbackPath $rigPath
$rigId = if ($rig.rigId) { [string]$rig.rigId } else { "lg-geolibre-local-01" }

# Extract and sort screens left-to-right by index (fallback to yawOffsetDeg)
$screenList = @()
if ($rig.screens) {
  foreach ($prop in $rig.screens.PSObject.Properties) {
    $id = $prop.Name
    $val = $prop.Value
    $idx = 0
    $yaw = 0.0
    if ($val -is [System.Management.Automation.PSCustomObject]) {
      $yaw = if ($null -ne $val.yawOffsetDeg) { [double]$val.yawOffsetDeg } else { 0.0 }
      $idx = if ($null -ne $val.index) { [double]$val.index } else { $yaw }
    } else {
      $yaw = [double]$val
      $idx = $yaw
    }
    $screenList += [PSCustomObject]@{
      Id           = $id
      SortKey      = $idx
      YawOffsetDeg = $yaw
    }
  }
}
$screenList = @($screenList | Sort-Object SortKey)
if ($screenList.Count -eq 0) {
  throw "No screens defined in rig.json."
}

$ProfileRoot = Join-Path $env:TEMP "geolibre_lg_poc_profiles"
New-Item -ItemType Directory -Force -Path $ProfileRoot | Out-Null

# Compute equal-width columns from logical working area so windows never clip on high-DPI displays
$workX = 0
$workY = 0
$workW = 1280
$workH = 720
try {
  Add-Type -AssemblyName System.Windows.Forms
  $area = [System.Windows.Forms.Screen]::PrimaryScreen.WorkingArea
  if ($area.Width -gt 0 -and $area.Height -gt 0) {
    $workX = $area.X
    $workY = $area.Y
    $workW = $area.Width
    $workH = $area.Height
  }
} catch { }

$count = $screenList.Count
$colW = [Math]::Floor($workW / $count)
$viewerH = if ($IncludeController) { [Math]::Floor($workH * 0.68) } else { $workH }

$windows = @()
for ($i = 0; $i -lt $count; $i++) {
  $scr = $screenList[$i]
  $maponlyVal = if ($CornerUI -and $i -eq 0) { "0" } else { "1" }
  $hudQuery = if ($Hud) { "&hud=1" } else { "" }
  $url = "$BaseUrl/viewer.html?screenId=$($scr.Id)&rigId=$([uri]::EscapeDataString($rigId))&maponly=$maponlyVal$hudQuery"
  $posX = $workX + ($i * $colW)
  $winW = if ($i -eq ($count - 1)) { $workW - ($i * $colW) } else { $colW }
  $windows += @{
    Name = $scr.Id
    Url  = $url
    Pos  = "$posX,$workY"
    Size = "$winW,$viewerH"
  }
}

if ($IncludeController) {
  $ctrlH = [Math]::Max(240, $workH - $viewerH)
  $ctrlW = [Math]::Min(960, $workW - 40)
  $windows += @{
    Name = "ctrl"
    Url  = "$BaseUrl/controller.html?token=$([uri]::EscapeDataString($Token))"
    Pos  = "$($workX + 20),$($workY + $viewerH)"
    Size = "$ctrlW,$ctrlH"
  }
}

foreach ($w in $windows) {
  $userData = Join-Path $ProfileRoot $w.Name
  $args = @(
    "--new-window",
    "--user-data-dir=$userData",
    "--window-position=$($w.Pos)",
    "--window-size=$($w.Size)",
    "--app=$($w.Url)"
  )
  Start-Process -FilePath $Browser -ArgumentList $args
}

$names = ($screenList | ForEach-Object { $_.Id }) -join ", "
$extra = @()
if ($CornerUI) { $extra += "CornerUI on $($screenList[0].Id)" }
if ($Hud) { $extra += "HUD enabled" }
if ($IncludeController) { $extra += "controller.html" }
$extraText = if ($extra.Count -gt 0) { " (" + ($extra -join ", ") + ")" } else { "" }
Write-Host "Launched $count GeoLibre-LG screens [$names] for rig '$rigId'$extraText."
