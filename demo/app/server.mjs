import http from "node:http";

const PORT = Number(process.env.DEMO_PORT || 4173);

const HTML = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <title>Todo Workspace</title>
  <style>
    body { font-family: system-ui, sans-serif; max-width: 520px; margin: 2rem auto; padding: 0 1rem; }
    .completed { text-decoration: line-through; color: #666; }
    nav { margin: 1rem 0; display: flex; gap: 0.5rem; }
  </style>
</head>
<body>
  <main>
    <h1>Todo Workspace</h1>
    <form id="todo-form">
      <label for="new-todo">New task</label>
      <input id="new-todo" type="text" placeholder="What needs to be done?" />
      <button type="submit">Add Task</button>
    </form>
    <nav aria-label="Filter tasks">
      <button type="button" data-filter="all">All</button>
      <button type="button" data-filter="active">Active</button>
      <button type="button" data-filter="completed">Completed</button>
    </nav>
    <ul aria-label="Task list"></ul>
    <p role="status">0 items left</p>
  </main>
  <script>
    const todos = [];
    let filter = "all";
    const form = document.getElementById("todo-form");
    const input = document.getElementById("new-todo");
    const list = document.querySelector("ul");
    const status = document.querySelector("[role=status]");

    function render() {
      const visible = todos.filter((t) =>
        filter === "all" ? true : filter === "active" ? !t.done : t.done
      );
      list.innerHTML = "";
      for (const item of visible) {
        const li = document.createElement("li");
        const label = document.createElement("label");
        const cb = document.createElement("input");
        cb.type = "checkbox";
        cb.checked = item.done;
        cb.setAttribute("aria-label", item.title);
        cb.onchange = () => {
          item.done = cb.checked;
          render();
        };
        const span = document.createElement("span");
        span.textContent = item.title;
        if (item.done) span.className = "completed";
        label.appendChild(cb);
        label.appendChild(document.createTextNode(" "));
        label.appendChild(span);
        li.appendChild(label);
        list.appendChild(li);
      }
      const left = todos.filter((t) => !t.done).length;
      status.textContent = left === 1 ? "1 item left" : left + " items left";
    }

    form.addEventListener("submit", (e) => {
      e.preventDefault();
      const val = input.value.trim();
      if (!val) return;
      todos.push({ title: val, done: false });
      input.value = "";
      render();
    });

    for (const btn of document.querySelectorAll("nav button")) {
      btn.addEventListener("click", () => {
        filter = btn.getAttribute("data-filter") || "all";
        render();
      });
    }
    render();
  </script>
</body>
</html>`;

const server = http.createServer((req, res) => {
  res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
  res.end(HTML);
});

server.listen(PORT, "127.0.0.1", () => {
  console.log(`Todo demo listening on http://127.0.0.1:${PORT}`);
});
