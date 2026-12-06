@echo off
rem get-model.bat - fetches SCNet-Tran from its authors' release and converts it into the model file the Android app packs
rem (the Core ML copy for iOS can only be made on macOS). It asks before downloading anything.
rem What it does, step by step, is at the top of get-model.mjs.
rem   models\get-model.bat [--yes] [--out=<folder>]
rem Needs Node.js 22 or later, git, curl and Python 3.11.
where node >nul 2>nul
if errorlevel 1 (
  echo Node.js 22 or later is needed: https://nodejs.org/
  exit /b 1
)
node "%~dp0get-model.mjs" %*
exit /b %errorlevel%
