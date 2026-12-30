; Checks how the installer reads its options (options.nsh). Installs nothing; its exit code is 0, or
; the number of the first check that failed.
; Build: makensis -DOUTFILE=<file> options-test.nsi    Run on Windows: options-test.exe /S
Unicode true
RequestExecutionLevel user
SilentInstall silent
Name "Option test"
OutFile "${OUTFILE}"
!include LogicLib.nsh
!include options.nsh

Var Number
Var Found

!macro Expect PARAMETERS NAME WANTED
  IntOp $Number $Number + 1
  ClearErrors
  ${Option} `${PARAMETERS}` `${NAME}` $Found
  ${If} ${Errors}
    StrCpy $Found "absent"
  ${EndIf}
  ${If} $Found S!= `${WANTED}`
    SetErrorLevel $Number
    Quit
  ${EndIf}
!macroend
!define Expect `!insertmacro Expect`

Section
  StrCpy $Number 0
  ${Expect} '/S /CSMS=https://csms.example:7102/api/ /CODE=AB-CD' "/CSMS=" "https://csms.example:7102/api/"
  ${Expect} '/S /CSMS=https://csms.example:7102/api/ /CODE=AB-CD' "/CODE=" "AB-CD"
  ${Expect} '/S /CSMS="http://localhost:7102" /CODE="AB-CD"' "/CSMS=" "http://localhost:7102"
  ${Expect} '/S "/CSMS=http://localhost:7102" "/CODE=AB-CD"' "/CSMS=" "http://localhost:7102"
  ${Expect} '/S "/CSMS=http://localhost:7102" "/CODE=AB-CD"' "/CODE=" "AB-CD"
  ${Expect} '/csms=http://a/b?c=d&e=/CODE=x   /S' "/CSMS=" "http://a/b?c=d&e=/CODE=x"
  ${Expect} '/CSMS=http://a/CODE=x' "/CODE=" "absent"
  ${Expect} '/CSMS= /CODE=x' "/CSMS=" ""
  ${Expect} '/CSMS="a b" /PORT=9000' "/CSMS=" "a b"
  ${Expect} '/CSMS="a b" /PORT=9000' "/PORT=" "9000"
  ${Expect} '/S /NOSETUP' "/NOSETUP" ""
  ${Expect} '/S' "/NOSETUP" "absent"
  ${Expect} '' "/CSMS=" "absent"
  ${Expect} '/CSMS=http://a\ /CODE=x' "/CSMS=" "http://a"
  ${Expect} '/CSMS="http://a\\" /CODE=x' "/CODE=" "x"
  ${Expect} '/CSMS="http://a\\" /CODE=x' "/CSMS=" "http://a"
  ${Expect} '/CODE=\ /S' "/CODE=" ""
  ${Expect} '/CODE=a\b' "/CODE=" "a\b"
  SetErrorLevel 0
SectionEnd
