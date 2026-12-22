# fonts

Most UI built with AI without intentional design ends up using Inter. Picking a better font takes opinions and following rules around sizes, weights, line-height, what pairs well.

![The font picker warning about a too-similar pair](docs/picker.png)

## Install

    git clone https://github.com/adeluise/fonts.git ~/.claude/skills/fonts

Then run `/fonts` in Claude Code from your project folder.

Requires Claude Code and Node 18+.

## How to use

`/fonts` opens a picker in your browser, on top of your actual running app. If you have no app yet, it shows a type specimen page instead.

## How it decides

The fonts and rules live in one file, `fonts.json`. The picker warns when a choice breaks a rule but never blocks it.

## What's next

Pairing suggestions that know the page. Claude reads what the page is for, how much text it has, and its tone, then says in a sentence whether the pair fits.
