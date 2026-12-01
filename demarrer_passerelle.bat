@echo off
title Passerelle OptiProd SQL Server (TAHWEEL-DZ-2\SQLEXPRESS)
color 0A

echo ========================================================================
echo   DEMARRAGE DE LA PASSERELLE OPTIPROD MRP <-> SQL SERVER EXPRESS
echo   Serveur cible : TAHWEEL-DZ-2\SQLEXPRESS (Base : OptiProd_STK)
echo ========================================================================
echo.

cd /d "C:\OptiProd-SQL-Bridge"
if errorlevel 1 (
color 0C
echo [ERREUR] Le dossier C:\OptiProd-SQL-Bridge est introuvable !
pause
exit /b 1
)

echo Lancement du serveur local sur http://localhost:3000 ...
echo (Gardez cette fenetre ouverte pendant l'utilisation d'OptiProd MRP)
echo.

npm start

pause