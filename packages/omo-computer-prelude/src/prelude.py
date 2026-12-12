# Eval-kernel `computer` global. Each helper is one ordinary `tool.computer(action="call", chain=...)` call and
# returns {"value", "report", "auditIds"}; there is no code cell behind it.
def _omo_computer_global():
    helpers = __HELPERS__

    class ComputerError(RuntimeError):
        def __init__(self, message, code, data, report):
            super().__init__(message)
            self.code = code
            self.data = data
            self.report = report

    def unwrap(result):
        details = result.get("details") if isinstance(result, dict) else None
        details = details if isinstance(details, dict) else {}
        if result.get("hasError"):
            raise ComputerError(
                details.get("message") or result.get("text") or "computer call failed",
                details.get("code"),
                details.get("data"),
                details.get("report"),
            )
        return details

    def call(chain):
        return unwrap(tool.computer(action="call", chain=chain))

    class Namespace:
        pass

    def attach(root, chain_of):
        for name in helpers:
            parts = name.split(".")
            node = root
            for part in parts[:-1]:
                if not hasattr(node, part):
                    setattr(node, part, Namespace())
                node = getattr(node, part)
            setattr(node, parts[-1], lambda params=None, _name=name: call(chain_of(_name, params or {})))
        return root

    def window(query=None):
        query = query or {}
        handle = attach(Namespace(), lambda method, params: [
            {"method": "windows", "args": [query]},
            {"method": method, "args": [params]},
        ])
        for short, helper in vars(getattr(handle, "window", Namespace())).items():
            if not hasattr(handle, short):
                setattr(handle, short, helper)
        return handle

    computer = Namespace()
    computer.window = window
    attach(computer, lambda method, params: [{"method": method, "args": [params]}])
    computer.close = lambda: unwrap(tool.computer(action="close"))
    computer.ComputerError = ComputerError
    return computer


computer = _omo_computer_global()
del _omo_computer_global
