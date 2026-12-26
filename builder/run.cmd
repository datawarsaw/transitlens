@echo off
setlocal EnableDelayedExpansion

set "SCRIPT_DIR=%~dp0"
set "REPO_DIR=%SCRIPT_DIR%.."
set "PORT=8765"
if not "%~1"=="" set "PORT=%~1"

set "PY_CMD="
if exist "%REPO_DIR%\.venv\Scripts\python.exe" (
    "%REPO_DIR%\.venv\Scripts\python.exe" -c "import openpyxl, tzdata" >nul 2>&1
    if !errorlevel! equ 0 (
        set "PY_CMD=%REPO_DIR%\.venv\Scripts\python.exe"
    )
)

if not defined PY_CMD (
    where python >nul 2>&1
    if !errorlevel! equ 0 (
        python -c "import openpyxl, tzdata" >nul 2>&1
        if !errorlevel! equ 0 (
            set "PY_CMD=python"
        )
    )
)

if not defined PY_CMD (
    where py >nul 2>&1
    if !errorlevel! equ 0 (
        py -3 -c "import openpyxl, tzdata" >nul 2>&1
        if !errorlevel! equ 0 (
            set "PY_CMD=py -3"
        )
    )
)

if not defined PY_CMD (
    echo [TransitLens GTFS Builder] Python 3 with openpyxl and tzdata was not found.
    echo Install dependencies first:
    echo     python -m pip install -r "%SCRIPT_DIR%requirements.txt"
    exit /b 1
)

echo Starting TransitLens GTFS Builder on http://127.0.0.1:%PORT%/ ...
%PY_CMD% "%SCRIPT_DIR%server.py" --port %PORT%
endlocal
