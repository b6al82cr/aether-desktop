@echo off
setlocal
set "APP=%~dp0app"
set "EXE=%APP%\node_modules\electron\dist\electron.exe"
if exist "%EXE%" goto run
echo Installing Aether Desktop dependencies, please wait...
pushd "%APP%"
call npm install --no-audit --no-fund
popd
if not exist "%EXE%" (
  echo Install failed. Run npm install in the app directory.
  pause
  exit /b 1
)
:run
start "" "%EXE%" "%APP%" %*
endlocal
