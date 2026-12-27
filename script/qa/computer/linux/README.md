# Linux live driver

`script/qa/computer/linux.ts` drives the computer-use engine against an X session that the driver starts itself. It never connects to a display it did not start.

```sh
bun script/qa/computer/linux.ts --session xvfb --scenario xft-dpi-scale --json
bun script/qa/computer/linux.ts --session xvfb --all
bun script/qa/computer/linux.ts --session xvnc --all
```

## Sessions

| Session      | What it starts                                                           | Where it runs                                    |
| ------------ | ------------------------------------------------------------------------ | ------------------------------------------------ |
| `xvfb`       | Xvfb, xfwm4, xcompmgr, a private session bus and the AT-SPI bus launcher | the QA container built from `Dockerfile`         |
| `xvfb-nobus` | the `xvfb` session without the accessibility bus                         | the QA container                                 |
| `xvnc`       | TigerVNC's Xvnc, xfwm4 with its compositor, a private session bus and the AT-SPI bus launcher | any host with those programs, Tk and GTK 3 |
| `none`       | no display server                                                        | anywhere                                         |
| `xorg`       | Xorg with the dummy video driver, the one session with kernel input      | directly on a host granted `/dev/uinput`, never in a container |

Every session gives its processes and the engine their own `XDG_RUNTIME_DIR` and `XDG_STATE_HOME` under the run directory. The `xvfb` session waits until xcompmgr owns `_NET_WM_CM_S0`, so a scenario always runs on the same capture path.

The `xvnc` session has a keyboard and a pointer that are not XTEST devices. A scenario types, clicks and presses the stop chord through them as the user would (`lib/rfb-user.ts`). The VNC server listens on a socket file in the run directory and on no network port.

## What a scenario drives

A scenario drives the engine binary unless it says `program: "live-session"`. The engine binary has no consent file to read yet, so it refuses every input on a real desktop. The live session is the `live_session` example of `omo-computer-backend-x11`: the same session over the same backend, with the consent view a host would hand it.

## `--all`

`--all` runs every registered scenario and prints one line at the end:

```text
SET linux/<session> pass=<n> fail=<n> blocked=<n>
```

A scenario that the session cannot admit, or that runs on a host missing a tool it needs, counts as blocked with its reason printed. It never counts as a pass.

The exit code is:

| Exit | Meaning                                                                     |
| ---- | --------------------------------------------------------------------------- |
| `0`  | every scenario that lists the session passed, and there is at least one     |
| `1`  | at least one scenario failed                                                |
| `2`  | the command line was wrong                                                  |
| `3`  | none failed, but one that lists the session was blocked, or nothing passed  |

A CI step that reads only the exit code is therefore red when the host stops shipping a tool a scenario needs. A scenario of another session is listed as blocked and changes nothing.
