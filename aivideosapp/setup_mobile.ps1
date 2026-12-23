# ClipFlow AI — Android & iPhone (iOS) Flutter Bootstrap Script
# Run from: C:\FlutterProjects\aivideos\aivideosapp
# Usage:    powershell -ExecutionPolicy Bypass -File .\setup_mobile.ps1

$ErrorActionPreference = 'Stop'

Write-Host '=== ClipFlow AI Flutter Mobile Setup ===' -ForegroundColor Cyan

if (-not (Get-Command flutter -ErrorAction SilentlyContinue)) {
  Write-Host 'ERROR: Flutter SDK was not found on your PATH.' -ForegroundColor Red
  Write-Host 'Install Flutter 3.22+ from https://docs.flutter.dev/get-started/install and add flutter\bin to PATH.' -ForegroundColor Yellow
  exit 1
}

Write-Host '1) Generating native Android & iOS platform runners (preserving lib/, test/, pubspec.yaml)...' -ForegroundColor Cyan
flutter create --platforms=android,ios --org com.clipflow.ai --project-name aivideosapp .
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }

# 2) Ensure AndroidManifest.xml declares INTERNET permission for open discovery & downloads
$manifestPath = Join-Path $PSScriptRoot 'android\app\src\main\AndroidManifest.xml'
if (Test-Path $manifestPath) {
  $manifest = Get-Content $manifestPath -Raw
  if ($manifest -notmatch 'android\.permission\.INTERNET') {
    $manifest = $manifest -replace '(<manifest[^>]*>)', "`$1`r`n    <uses-permission android:name=`"android.permission.INTERNET`"/>"
    Set-Content -Path $manifestPath -Value $manifest -Encoding UTF8
    Write-Host '   + Added android.permission.INTERNET to AndroidManifest.xml' -ForegroundColor Green
  }
}

# 3) Expose iOS local video_store folder in Apple Files app (UIFileSharingEnabled + LSSupportsOpeningDocumentsInPlace)
$plistPath = Join-Path $PSScriptRoot 'ios\Runner\Info.plist'
if (Test-Path $plistPath) {
  $plist = Get-Content $plistPath -Raw
  if ($plist -notmatch 'UIFileSharingEnabled') {
    $injection = @"
	<key>UIFileSharingEnabled</key>
	<true/>
	<key>LSSupportsOpeningDocumentsInPlace</key>
	<true/>
</dict>
"@
    $plist = $plist -replace '</dict>\s*</plist>', "$injection</plist>"
    Set-Content -Path $plistPath -Value $plist -Encoding UTF8
    Write-Host '   + Enabled Apple Files visibility (UIFileSharingEnabled) in ios/Runner/Info.plist' -ForegroundColor Green
  }
}

Write-Host '2) Installing Flutter packages (flutter pub get)...' -ForegroundColor Cyan
flutter pub get
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }

Write-Host '3) Running unit tests (flutter test)...' -ForegroundColor Cyan
flutter test
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }

Write-Host ''
Write-Host 'All set! Connect an Android phone/emulator or iOS simulator/iPhone and run:' -ForegroundColor Green
Write-Host '   flutter run' -ForegroundColor White
