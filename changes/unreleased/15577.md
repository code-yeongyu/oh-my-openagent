### Fixed

- `omo sync recover` now asks again when you type a valid recovery phrase that this account never enrolled, up to three times in the same run, instead of ending the command; a typo is still asked again as before, and after the third such phrase it ends with the same message as today (#15573).
