import express from "express";
import fs from "node:fs";
import path from "node:path";
import { Environment } from "@matter/main";
import { OnOff } from "@matter/main/clusters/on-off";
import { CommissioningController } from "@project-chip/matter.js";
import { ManualPairingCodeCodec } from "@matter/main/types";

// ================= CẤU HÌNH MẶC ĐỊNH =================
const PORT = 3008;
const STORAGE_DIR = path.resolve("./matter-storage");
const CONFIG_FILE = path.resolve("./pump-config.json");
const LOG_FILE = path.resolve("./pump-runtime.log");

let config = {
    onSeconds: 40,       // Mặc định 40 giây bật
    offMinutes: 8,       // Mặc định 8 phút tắt
    offSeconds: 0,       // Thêm giây lẻ nếu muốn chỉnh chi tiết
    autoEnabled: true,   // Tự động chạy chu kỳ hay không
};

if (fs.existsSync(CONFIG_FILE)) {
    try {
        config = { ...config, ...JSON.parse(fs.readFileSync(CONFIG_FILE, "utf8")) };
    } catch (e) {
        console.error("Lỗi đọc config.json, dùng mặc định:", e.message);
    }
}

function saveConfig() {
    fs.writeFileSync(CONFIG_FILE, JSON.stringify(config, null, 2));
}

// ================= BIẾN TRẠNG THÁI RUNTIME =================
let controller = null;
let targetNode = null;
let isCommissioned = false;
let currentRelayState = false; // true = ON, false = OFF
let currentPhase = "IDLE";     // "ON" | "OFF" | "MANUAL" | "UNPAIRED"
let phaseEndTime = 0;          // Timestamp kết thúc pha hiện tại
let cycleTimer = null;         // Reference của setTimeout để hủy động khi đổi tham số
let logs = [];

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const nowStr = () => new Date().toLocaleString("vi-VN", { hour12: false });

function addLog(msg) {
    const line = `[${nowStr()}] ${msg}`;
    console.log(line);
    logs.unshift(line);
    if (logs.length > 50) logs.pop();

    // Ghi thêm ra file trên ổ cứng để sáng hôm sau kiểm tra nếu có sự cố ban đêm
    try {
        fs.appendFileSync(LOG_FILE, line + "\n");
    } catch (_) {}
}

// ================= BẮT LỖI TOÀN CỤC CHỐNG SẬP APP =================
process.on("uncaughtException", (err) => {
    addLog(`[CRITICAL] Lỗi hệ thống: ${err.message}`);
});
process.on("unhandledRejection", (reason) => {
    addLog(`[CRITICAL] Lỗi bất đồng bộ: ${reason}`);
});

// Hàm bọc Timeout chống treo lệnh Matter mãi mãi
function withTimeout(promise, ms, errorMsg = "Hết thời gian chờ (Timeout)") {
    let timer;
    const timeout = new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(errorMsg)), ms);
    });
    return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

// ================= ĐIỀU KHIỂN MATTER (ĐÃ GIA CỐ) =================
async function getOnOffCluster(forceReconnect = false) {
    if (!targetNode) throw new Error("Chưa ghép nối ổ cắm Matter.");

    if (forceReconnect || !targetNode.isConnected) {
        addLog("Đang thiết lập lại kết nối tới ổ cắm qua LAN...");
        try {
            await withTimeout(targetNode.disconnect(), 3000);
        } catch (_) {}
        await withTimeout(targetNode.connect(), 8000, "Timeout khi kết nối lại Node");
    }

    for (const dev of targetNode.getDevices()) {
        const cluster = dev.getClusterClient(OnOff.Complete);
        if (cluster) return cluster;
    }
    throw new Error("Không tìm thấy OnOff Cluster trên thiết bị.");
}

async function setPlugState(turnOn) {
    const label = turnOn ? "BẬT (ON)" : "TẮT (OFF)";
    for (let attempt = 1; attempt <= 4; attempt++) {
        try {
            // Từ lần thử thứ 2 trở đi, ép ngắt kết nối cũ để phá vỡ "Zombie Socket"
            const forceReconnect = attempt > 1;
            const onOff = await getOnOffCluster(forceReconnect);

            if (turnOn) {
                await withTimeout(onOff.on(), 5000, "Timeout lệnh ON");
            } else {
                await withTimeout(onOff.off(), 5000, "Timeout lệnh OFF");
            }

            currentRelayState = turnOn;
            addLog(`Thành công: ${label}`);
            return true;
        } catch (err) {
            addLog(`Lỗi lần ${attempt} khi ${label}: ${err.message}`);
            await sleep(2000);
        }
    }
    addLog(`CẢNH BÁO NGHIÊM TRỌNG: Thất bại hoàn toàn khi ${label} sau 4 lần thử!`);
    return false;
}

// ================= BỘ LẬP LỊCH ĐỘNG (KHÔNG RESTART PROCESS) =================
function stopScheduler() {
    if (cycleTimer) {
        clearTimeout(cycleTimer);
        cycleTimer = null;
    }
}

async function runCycleStep(turnOnNext) {
    stopScheduler();

    if (!isCommissioned) {
        currentPhase = "UNPAIRED";
        phaseEndTime = 0;
        return;
    }

    if (!config.autoEnabled) {
        currentPhase = "MANUAL";
        phaseEndTime = 0;
        return;
    }

    if (turnOnNext) {
        const ok = await setPlugState(true);
        const onMs = Math.max(1, Number(config.onSeconds)) * 1000;
        currentPhase = "ON";
        phaseEndTime = Date.now() + onMs;

        if (!ok) addLog("Cảnh báo: Không gửi được lệnh BẬT, vẫn đếm hết pha để thử lại.");

        cycleTimer = setTimeout(() => {
            runCycleStep(false);
        }, onMs);
    } else {
        await setPlugState(false);
        await sleep(800);
        await setPlugState(false);

        const offMs = Math.max(1, Number(config.offMinutes) * 60 + Number(config.offSeconds)) * 1000;
        currentPhase = "OFF";
        phaseEndTime = Date.now() + offMs;

        cycleTimer = setTimeout(() => {
            runCycleStep(true);
        }, offMs);
    }
}

// ================= KHỞI TẠO MATTER CONTROLLER =================
async function initMatter() {
    const environment = Environment.default;
    environment.vars.set("storage.path", STORAGE_DIR);

    controller = new CommissioningController({
        environment: { environment, id: "tam-bop-pump-controller" },
        autoConnect: false,
        adminFabricLabel: "TamBopFarm",
    });

    await controller.start();

    const nodes = controller.getCommissionedNodes();
    if (nodes.length > 0) {
        targetNode = await controller.getNode(nodes[0]);
        isCommissioned = true;
        addLog(`Đã nạp cấu hình ổ cắm từ ổ cứng (NodeId: ${nodes[0]})`);
        if (config.autoEnabled) {
            runCycleStep(true);
        } else {
            currentPhase = "MANUAL";
        }
    } else {
        isCommissioned = false;
        currentPhase = "UNPAIRED";
        addLog("Chưa ghép nối thiết bị. Hãy mở giao diện Web để nhập mã 11 số.");
    }
}

// ================= WEB SERVER & GIAO DIỆN =================
const app = express();
app.use(express.json());

app.get("/api/status", (req, res) => {
    const remainingSec = phaseEndTime > Date.now() ? Math.ceil((phaseEndTime - Date.now()) / 1000) : 0;
    res.json({
        isCommissioned,
        currentRelayState,
        currentPhase,
        remainingSec,
        config,
        logs,
    });
});

app.post("/api/pair", async (req, res) => {
    try {
        if (isCommissioned) {
            return res.status(400).json({ error: "Thiết bị đã được ghép nối rồi." });
        }
        const rawCode = String(req.body.code || "").replace(/[^0-9]/g, "");
        if (rawCode.length < 11) {
            return res.status(400).json({ error: "Mã ghép nối phải có đủ 11 chữ số." });
        }

        addLog(`Đang ghép nối với mã ${rawCode}...`);
        const pairingData = ManualPairingCodeCodec.decode(rawCode);
        const nodeId = await controller.commissionNode({
            passcode: pairingData.passcode,
            discovery: {
                identifierData:
                    pairingData.shortDiscriminator !== undefined
                        ? { shortDiscriminator: pairingData.shortDiscriminator }
                        : {},
            },
        });

        targetNode = await controller.getNode(nodeId);
        isCommissioned = true;
        addLog(`Ghép nối thành công! NodeId: ${nodeId}`);

        if (config.autoEnabled) {
            runCycleStep(true);
        } else {
            currentPhase = "MANUAL";
        }

        res.json({ ok: true });
    } catch (err) {
        addLog(`Ghép nối thất bại: ${err.message}`);
        res.status(500).json({ error: err.message });
    }
});

app.post("/api/manual", async (req, res) => {
    try {
        if (!isCommissioned) return res.status(400).json({ error: "Chưa ghép nối ổ cắm." });
        const turnOn = Boolean(req.body.on);

        config.autoEnabled = false;
        saveConfig();
        stopScheduler();
        currentPhase = "MANUAL";
        phaseEndTime = 0;

        addLog(`Thao tác thủ công: ${turnOn ? "BẬT" : "TẮT"}`);
        const ok = await setPlugState(turnOn);
        res.json({ ok });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.post("/api/config", async (req, res) => {
    try {
        const { onSeconds, offMinutes, offSeconds, autoEnabled } = req.body;
        if (onSeconds !== undefined) config.onSeconds = Math.max(1, Number(onSeconds));
        if (offMinutes !== undefined) config.offMinutes = Math.max(0, Number(offMinutes));
        if (offSeconds !== undefined) config.offSeconds = Math.max(0, Number(offSeconds));
        if (autoEnabled !== undefined) config.autoEnabled = Boolean(autoEnabled);

        if (config.offMinutes === 0 && config.offSeconds === 0) {
            config.offSeconds = 10;
        }

        saveConfig();
        addLog(`Cập nhật cấu hình: Bật ${config.onSeconds}s / Nghỉ ${config.offMinutes}p ${config.offSeconds}s | Auto: ${config.autoEnabled ? "BẬT" : "TẮT"}`);

        if (!isCommissioned) {
            return res.json({ ok: true });
        }

        if (config.autoEnabled) {
            runCycleStep(true);
        } else {
            stopScheduler();
            currentPhase = "MANUAL";
            phaseEndTime = 0;
            await setPlugState(false);
        }

        res.json({ ok: true });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.get("/", (req, res) => {
    res.send(`<!DOCTYPE html>
<html lang="vi">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>Điều khiển Bơm Khí Canh Matter</title>
<style>
  body { font-family: system-ui, -apple-system, sans-serif; background: #0f172a; color: #e2e8f0; max-width: 520px; margin: 20px auto; padding: 0 16px; }
  .card { background: #1e293b; border-radius: 12px; padding: 18px; margin-bottom: 16px; border: 1px solid #334155; }
  h2 { margin: 0 0 12px; font-size: 18px; color: #34d399; }
  .row { display: flex; gap: 10px; align-items: center; margin-bottom: 12px; }
  input { background: #0f172a; border: 1px solid #475569; color: #fff; padding: 10px; border-radius: 8px; width: 100%; font-size: 15px; }
  button { background: #10b981; color: #064e3b; font-weight: 700; border: none; padding: 10px 16px; border-radius: 8px; cursor: pointer; font-size: 14px; }
  button:hover { background: #34d399; }
  button.off { background: #ef4444; color: #fff; }
  button.sec { background: #3b82f6; color: #fff; }
  button:disabled { opacity: 0.5; cursor: not-allowed; }
  .badge { display: inline-block; padding: 4px 10px; border-radius: 999px; font-size: 13px; font-weight: 600; }
  .on-badge { background: #065f46; color: #6ee7b7; }
  .off-badge { background: #7f1d1d; color: #fca5a5; }
  .timer { font-size: 28px; font-weight: 800; color: #38bdf8; margin: 8px 0; }
  .logs { background: #020617; padding: 10px; border-radius: 8px; font-family: monospace; font-size: 12px; height: 180px; overflow-y: auto; color: #94a3b8; }
  label { font-size: 13px; color: #94a3b8; display: block; margin-bottom: 4px; }
</style>
</head>
<body>
  <div class="card" id="pairCard" style="display:none;">
    <h2>1. Ghép nối ổ cắm Matter</h2>
    <p style="font-size:13px;color:#94a3b8;margin-top:0;">Mở Smart Life &rarr; Cài đặt Matter Device &rarr; <b>Share via Matter Gateway</b> để lấy mã 11 số:</p>
    <div class="row">
      <input id="pairCode" placeholder="Nhập mã 11 chữ số..." />
      <button id="pairBtn" onclick="pairDevice()">Kết nối</button>
    </div>
  </div>

  <div class="card">
    <h2>Trạng thái Bơm hiện tại</h2>
    <div style="display:flex;justify-content:space-between;align-items:center;">
      <div>
        <span id="relayBadge" class="badge off-badge">ĐANG TẮT</span>
        <span id="phaseText" style="font-size:13px;color:#94a3b8;margin-left:8px;">Chế độ: --</span>
      </div>
      <div class="timer" id="countdown">--:--</div>
    </div>
    <div class="row" style="margin-top:12px;margin-bottom:0;">
      <button onclick="manualSwitch(true)" style="flex:1;">BẬT THỦ CÔNG</button>
      <button class="off" onclick="manualSwitch(false)" style="flex:1;">TẮT THỦ CÔNG</button>
    </div>
  </div>

  <div class="card">
    <h2>Tham số Lập lịch Tuần hoàn</h2>
    <div class="row">
      <div style="flex:1;">
        <label>Thời gian BẬT (giây)</label>
        <input type="number" id="onSec" min="1" />
      </div>
      <div style="flex:1;">
        <label>Thời gian NGHỈ (phút)</label>
        <input type="number" id="offMin" min="0" />
      </div>
      <div style="flex:1;">
        <label>NGHỈ thêm (giây)</label>
        <input type="number" id="offSec" min="0" max="59" />
      </div>
    </div>
    <div class="row" style="margin-bottom:0;">
      <button class="sec" onclick="saveSchedule(true)" style="flex:2;">Lưu & Chạy Tự Động</button>
      <button class="off" onclick="saveSchedule(false)" style="flex:1;">Dừng Auto</button>
    </div>
  </div>

  <div class="card">
    <h2>Nhật ký hoạt động</h2>
    <div class="logs" id="logBox"></div>
  </div>

<script>
  let loadedConfig = false;

  function fmtTime(sec) {
    const m = String(Math.floor(sec / 60)).padStart(2, '0');
    const s = String(sec % 60).padStart(2, '0');
    return m + ':' + s;
  }

  async function refresh() {
    try {
      const res = await fetch('/api/status');
      const data = await res.json();

      document.getElementById('pairCard').style.display = data.isCommissioned ? 'none' : 'block';

      const badge = document.getElementById('relayBadge');
      badge.textContent = data.currentRelayState ? 'BƠM ĐANG CHẠY' : 'BƠM ĐANG TẮT';
      badge.className = 'badge ' + (data.currentRelayState ? 'on-badge' : 'off-badge');

      document.getElementById('phaseText').textContent = 'Pha: ' + data.currentPhase;
      document.getElementById('countdown').textContent = data.remainingSec > 0 ? fmtTime(data.remainingSec) : '--:--';

      if (!loadedConfig) {
        document.getElementById('onSec').value = data.config.onSeconds;
        document.getElementById('offMin').value = data.config.offMinutes;
        document.getElementById('offSec').value = data.config.offSeconds;
        loadedConfig = true;
      }

      document.getElementById('logBox').innerHTML = data.logs.map(l => '<div>' + l + '</div>').join('');
    } catch (e) {}
  }

  async function pairDevice() {
    const btn = document.getElementById('pairBtn');
    const code = document.getElementById('pairCode').value;
    btn.disabled = true; btn.textContent = 'Đang ghép...';
    const res = await fetch('/api/pair', {
      method: 'POST', headers: {'Content-Type': 'application/json'},
      body: JSON.stringify({ code })
    });
    const data = await res.json();
    btn.disabled = false; btn.textContent = 'Kết nối';
    if (data.error) alert('Lỗi: ' + data.error);
    refresh();
  }

  async function manualSwitch(on) {
    await fetch('/api/manual', {
      method: 'POST', headers: {'Content-Type': 'application/json'},
      body: JSON.stringify({ on })
    });
    refresh();
  }

  async function saveSchedule(autoEnabled) {
    const onSeconds = Number(document.getElementById('onSec').value);
    const offMinutes = Number(document.getElementById('offMin').value);
    const offSeconds = Number(document.getElementById('offSec').value);
    await fetch('/api/config', {
      method: 'POST', headers: {'Content-Type': 'application/json'},
      body: JSON.stringify({ onSeconds, offMinutes, offSeconds, autoEnabled })
    });
    refresh();
  }

  setInterval(refresh, 1000);
  refresh();
</script>
</body>
</html>`);
});

// Tắt bơm an toàn khi dừng tiến trình Node
process.on("SIGINT", async () => {
    stopScheduler();
    if (isCommissioned) {
        addLog("Đang thoát -> TẮT BƠM khẩn cấp...");
        await setPlugState(false);
    }
    if (controller) await controller.close();
    process.exit(0);
});

// Mở Web Server trước để luôn truy cập được giao diện http://localhost:3008
app.listen(PORT, "0.0.0.0", () => {
    console.log(`\n>>> Mở trình duyệt truy cập: http://localhost:${PORT} <<<\n`);
});

// Khởi chạy Matter Controller
initMatter().catch((err) => {
    addLog(`Lỗi khởi chạy Matter: ${err.message}`);
});