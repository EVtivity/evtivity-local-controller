@echo off
rem EVtivity Local Controller: the command line. It runs the package's own copy, so a downloaded
rem release never replaces the updater that can take it back.
"%~dp0..\package\node\node.exe" --use-system-ca "%~dp0..\package\app\dist\native\cli.js" %*
