# Textual TUI

Textual builds rich, interactive terminal UIs. Use the public `textual` import
for workers and parameterize the app:

```python
from textual import events, work
from textual.app import App, ComposeResult
from textual.widgets import Input, Static


class FetchApp(App[None]):
    def compose(self) -> ComposeResult:
        yield Input(placeholder="URL", id="url")
        yield Static(id="result")

    @work(exclusive=True)
    async def fetch(self, url: str) -> None:
        import httpx

        async with httpx.AsyncClient(timeout=10.0) as client:
            response = await client.get(url)
        self.query_one("#result", Static).update(
            f"{response.status_code} - {len(response.text)} bytes",
        )

    def on_input_submitted(self, event: Input.Submitted) -> None:
        self.fetch(event.value)

    def on_key(self, event: events.Key) -> None:
        if event.key == "escape":
            self.exit()


FetchApp().run()
```

Use `@work(exclusive=True)` or `run_worker` for blocking network, disk, or CPU
work; workers follow the app lifecycle and are cancelled when the app exits.
Textual 8.2.8 exposes the decorator from `textual`, not `textual.work`.

For reactive state, use `reactive[T]` and `render()`:

```python
from textual.reactive import reactive
from textual.widgets import Label


class CountLabel(Label):
    count: reactive[int] = reactive(0)

    def render(self) -> str:
        return str(self.count)
```

Use `textual run --dev app.py` for hot reload. Test with `app.run_test()` and
the pilot API. Use a TUI for a full-screen interactive surface; use Typer and
Rich for a structured one-shot CLI.
