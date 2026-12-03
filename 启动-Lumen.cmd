@echo off
setlocal
set "APP=%~dp0app"
set "EXE=%APP%\node_modules\electron\dist\electron.exe"
if exist "%EXE%" goto run
echo Electron is not installed in app\node_modules.
echo Installing dependencies, please wait...
pushd "%APP%"
call npm install --no-audit --no-fund
popd
if not exist "%EXE%" (
  echo.
  echo Install failed. Open a terminal and run:
  echo   cd /d "%APP%"
  echo   npm install
  pause
  exit /b 1
)
:run
start "" "%EXE%" "%APP%" %*
endlocal
