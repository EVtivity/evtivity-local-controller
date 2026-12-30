; ${Option} <parameters> <name> <variable>: the value of an option of the command line, such as
; "/CSMS=". It ends at the next space outside quotes, so an address with slashes needs none, and
; /CSMS=x, /CSMS="x" and "/CSMS=x" are the same (GetOptions of NSIS ends a value at every slash).
; Backslashes at the end go: they would hide the quote after the value in a command line.
; Sets the error flag when the option is absent. options-test.nsi checks it.
!macro Option PARAMETERS NAME VARIABLE
  Push `${PARAMETERS}`
  Push `${NAME}`
  Call Option
  Pop ${VARIABLE}
!macroend
!define Option `!insertmacro Option`

Function Option
  Exch $R0 ; the name
  Exch
  Exch $R1 ; what is left of the parameters
  Push $R2 ; the word so far, without its quotes
  Push $R3 ; the next character
  Push $R4 ; yes between quotes
  Push $R5 ; the length of the name
  Push $R6
  StrLen $R5 $R0
  StrCpy $R2 ""
  StrCpy $R4 no
  next:
    StrCpy $R3 $R1 1
    StrCpy $R1 $R1 "" 1
    StrCmp $R3 "" word
    StrCmp $R3 '"' quote
    StrCmp $R4 yes add
    StrCmp $R3 " " word
    StrCmp $R3 "$\t" word
  add:
    StrCpy $R2 "$R2$R3"
    Goto next
  quote:
    StrCmp $R4 yes 0 +3
    StrCpy $R4 no
    Goto next
    StrCpy $R4 yes
    Goto next
  word:
    StrCpy $R6 $R2 $R5
    StrCmp $R6 $R0 found
    StrCpy $R2 ""
    StrCmp $R3 "" 0 next
    SetErrors
    Goto done
  found:
    ClearErrors
    StrCpy $R2 $R2 "" $R5
  tail:
    StrCpy $R6 $R2 1 -1
    StrCmp $R6 "\" 0 done
    StrCpy $R2 $R2 -1
    Goto tail
  done:
  StrCpy $R0 $R2
  Pop $R6
  Pop $R5
  Pop $R4
  Pop $R3
  Pop $R2
  Pop $R1
  Exch $R0
FunctionEnd
