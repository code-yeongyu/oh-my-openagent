### Fixed

- Browser skill: the BrowserSkill engine works again with an extension still on protocol 1.x. omowright 0.3.13 moved every install to the bsk 0.6.0 daemon, which refuses 1.x extensions, so the browser showed as disconnected. The bundled omowright 0.3.14 keeps the daemon on the release the connected extension speaks and moves an install back to 0.5.0 when its daemon is refusing a 1.x extension (code-yeongyu/omowright#405).
