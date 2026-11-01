@echo off
title WA-Auto Enterprise Suite (PostgreSQL 16)
echo ======================================================================
echo   Starting WA-Auto Enterprise Suite (Native PostgreSQL 16 Active)
echo ======================================================================
echo Backend Port:  3001
echo Frontend Port: 3000
echo.
call npm run dev
pause

