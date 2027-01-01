# Changelog

## 0.2.2

The images in the Orca store and the README show a new example: you think a feature through with an agent, and your colleagues watch and suggest answers. The plugin works as it did in 0.2.1 and asks for the same access.

## 0.2.1

The plugin's page in the Orca store now has a cover image and a screenshot. The plugin works as it did in 0.2.0 and asks for the same access.

## 0.2.0

If you use version 0.1.0, update. Version 0.2.0 fixes a bug that could let in a guest you did not choose, and it encrypts what you share. Stop your share first, then run:

```sh
orca plugin update ruslan-volkov.live-session-share
```

The new version asks for the same access as 0.1.0.

### Security

- A double click on **Approve** could also approve the next guest in the list. **Approve** and **Deny** now do nothing for a second after the list changes.
- Cloudflare or Pinggy could read the terminal text that passed through them. Your computer and each guest's browser now encrypt every message between them. The README gives the limit of that under [Privacy and security](README.md#privacy-and-security).

### Added

- An approved guest can suggest a prompt. You read it in the panel, then copy or dismiss it. The plugin never types in your terminal.
- When you open another workspace during a share, the panel names the workspace that the share belongs to.

### Fixed

- The panel no longer flashes when you press a button. Every button turned off until the plugin answered, and now they stay on.

## 0.1.0

The first version. You share one terminal through a link, and approve each guest before they see anything.
