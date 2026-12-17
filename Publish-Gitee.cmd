@echo off
rem 本地发布 Gitee 发行版（CI 不再同步 Gitee）
rem 先等 CI 把 GitHub Release 发布完成；默认按 daemon 当前版本上传。
setlocal
chcp 65001 >nul 2>&1

node "%~dp0scripts\gitee-publish-local.js" %*
set "EXIT_CODE=%ERRORLEVEL%"
echo.
if "%EXIT_CODE%"=="0" (
  echo Gitee 发行版发布完成。
) else (
  echo Gitee 发行版发布失败，退出码 %EXIT_CODE%。
)
if "%~1"=="" pause
exit /b %EXIT_CODE%
