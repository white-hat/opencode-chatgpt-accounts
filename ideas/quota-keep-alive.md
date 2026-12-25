# Quota pause and keep-alive

Future idea: send pause and resume prompts through OpenCode’s session API. The plugin does not send these prompts today.

Only target sessions freshly confirmed to be busy and actively working. Send a clearly automated warning, for example:

> Automated quota warning: Stop work and pause now. Do not call tools. Keep the session alive until you receive an explicit quota-reset message; do not continue the task before then.

An external timer could send a minimal keep-alive prompt every 10 minutes while the pause remains valid. Request no tool calls or reasoning, but do not assume either can be guaranteed: the model controls its response, and a session cannot reliably schedule itself without an external timer.

Track accepted pause prompts separately from compaction requests. When fresh usage confirms the reset, match the original session, profile, and account, then send: “Automated quota notice: The limit has reset. Continue your work.” Skip sessions that were idle at the time of the warning or only received compaction.

Keep-alives consume quota and may affect cache retention or cost; evaluate that tradeoff before enabling them.
