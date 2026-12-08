/* HTTP-клиент и WebSocket-соединение с бэкендом. */

const android = () => window.AndroidSip || null;

function androidCall(action, body) {
  const a = android();
  if (!a) throw new Error("Android bridge недоступен");
  const raw = a.request(JSON.stringify({ action }), body ? JSON.stringify(body) : "");
  let data;
  try { data = JSON.parse(raw); } catch { throw new Error("Некорректный ответ Android bridge"); }
  if (data && data.ok === false) throw new Error(data.error || "Ошибка Android bridge");
  return data.result !== undefined ? data.result : data;
}

export async function api(path, { method = "GET", body } = {}) {
  if (android()) {
    const action = `${method} ${path}`;
    return androidCall(action, body);
  }
  const options = { method, headers: {} };
  if (body !== undefined) {
    options.headers["Content-Type"] = "application/json";
    options.body = JSON.stringify(body);
  }
  const response = await fetch(path, options);
  if (!response.ok) {
    let message = `${response.status} ${response.statusText}`;
    try {
      const data = await response.json();
      if (data && data.detail) {
        message = typeof data.detail === "string" ? data.detail : JSON.stringify(data.detail);
      }
    } catch {
      /* тело не JSON — оставляем статус */
    }
    throw new Error(message);
  }
  if (response.status === 204) return null;
  return response.json();
}

export function connectLive({ onEvent, onStatus }) {
  if (android()) {
    window.__androidSipEvent = (raw) => {
      try {
        const payload = typeof raw === "string" ? JSON.parse(raw) : raw;
        if (payload && payload.type === "ping") return;
        onEvent?.(payload);
      } catch (e) {
        console.error("Некорректное Android событие", e);
      }
    };
    onStatus?.("online");
    try { androidCall("CONNECT_LIVE", {}); } catch {}
    return { close() { window.__androidSipEvent = null; try { androidCall("CLOSE_LIVE", {}); } catch {} } };
  }
  let socket = null;
  let attempt = 0;
  let closed = false;

  const open = () => {
    const protocol = location.protocol === "https:" ? "wss" : "ws";
    socket = new WebSocket(`${protocol}://${location.host}/ws`);

    socket.onopen = () => {
      attempt = 0;
      onStatus?.("online");
    };

    socket.onmessage = (event) => {
      let payload;
      try {
        payload = JSON.parse(event.data);
      } catch (error) {
        console.error("Некорректное сообщение WebSocket", error);
        return;
      }
      if (payload && payload.type === "ping") return;
      onEvent?.(payload);
    };

    socket.onerror = () => {
      try { socket.close(); } catch { /* ignore */ }
    };

    socket.onclose = () => {
      onStatus?.("offline");
      if (closed) return;
      attempt += 1;
      const delay = Math.min(6000, 400 * attempt);
      setTimeout(open, delay);
    };
  };

  open();

  return {
    close() {
      closed = true;
      socket?.close();
    },
  };
}
