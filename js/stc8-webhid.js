/**
 * Keepteen STC8H / AI8H WebHID 在线烧录驱动模块
 * 兼容芯片内置出厂 USB Bootloader ("STC USB Writer", VID: 0x34BF, PID: 0x1001)
 * 特点：纯前端零依赖，支持 Intel HEX 与 BIN 解析，默认保留芯片出厂低功耗 Option 字节
 */

export const STC_VID = 0x34bf;
export const STC_PID = 0x1001;

const STC_HID_SIZE = 64;
const STC_PAGE_SIZE = 128;
const STC_PREFIX = 0x46;
const STC_BREAK = 0x5a;
const STC_SUFFIX = 0x16;
const STC_TX_CODE = 0x6a;
const STC_RX_CODE = 0x68;

const STC_CMD_INIT = 0x00;
const STC_CMD_BAUD_SET = 0x01;
const STC_CMD_BAUD_CHECK = 0x05;
const STC_CMD_ERASE = 0x03;
const STC_CMD_WRITE = 0x32;
const STC_CMD_WRITE_CONT = 0x02;
const STC_CMD_EXIT = 0xff;

/** 已知 STC8H / AI8H USB 芯片字典（未知 ID 仍按默认 64KB 放行兼容） */
const KNOWN_DEVICES = {
  0xf781: { name: "STC8H8K16U", flashSize: 16384 },
  0xf782: { name: "STC8H8K32U", flashSize: 32768 },
  0xf783: { name: "STC8H8K60U", flashSize: 61440 },
  0xf784: { name: "STC8H8K64U", flashSize: 65024 },
  0xf785: { name: "STC8H8K48U", flashSize: 49152 },
  0xf7b2: { name: "AI8H2K32U", flashSize: 32768 },
  0xf7b1: { name: "AI8H2K16U", flashSize: 16384 },
  0x78a3: { name: "AI8H2K32U", flashSize: 32768 }
};

/**
 * 解析 Intel HEX 文本为连续的二进制 Uint8Array（空白区域填充 0xFF）
 * @param {string} hexText Intel HEX 文件内容
 * @returns {Uint8Array} 解析后的固件镜像
 */
export function parseIntelHex(hexText) {
  const lines = hexText.split(/\r?\n/);
  const chunks = [];
  let upperAddr = 0;
  let maxAddr = 0;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line || line[0] !== ":") continue;

    const byteCount = parseInt(line.substr(1, 2), 16);
    const addr = parseInt(line.substr(3, 4), 16);
    const recordType = parseInt(line.substr(7, 2), 16);

    // 校验行校验和
    let sum = 0;
    const totalBytes = byteCount + 5;
    for (let j = 0; j < totalBytes; j++) {
      sum += parseInt(line.substr(1 + j * 2, 2), 16);
    }
    if ((sum & 0xff) !== 0) {
      throw new Error(`Intel HEX checksum error at line ${i + 1}`);
    }

    if (recordType === 0x00) {
      // 普通数据记录
      const fullAddr = upperAddr + addr;
      const bytes = new Uint8Array(byteCount);
      for (let b = 0; b < byteCount; b++) {
        bytes[b] = parseInt(line.substr(9 + b * 2, 2), 16);
      }
      chunks.push({ addr: fullAddr, bytes });
      if (fullAddr + byteCount > maxAddr) {
        maxAddr = fullAddr + byteCount;
      }
    } else if (recordType === 0x01) {
      // 文件结束记录
      break;
    } else if (recordType === 0x02) {
      // 扩展段地址
      upperAddr = parseInt(line.substr(9, 4), 16) << 4;
    } else if (recordType === 0x04) {
      // 扩展线性地址
      upperAddr = parseInt(line.substr(9, 4), 16) << 16;
    }
  }

  if (maxAddr === 0) {
    throw new Error("HEX file contains no valid firmware data.");
  }

  const image = new Uint8Array(maxAddr);
  image.fill(0xff);
  for (const chunk of chunks) {
    image.set(chunk.bytes, chunk.addr);
  }
  return image;
}

/**
 * STC8H / AI8H WebHID 烧录器类
 */
export class Stc8WebHidFlasher {
  /**
   * @param {(msg: string, level?: string) => void} onLog 日志回调
   * @param {(percent: number) => void} onProgress 进度回调 (0-100)
   */
  constructor(onLog = () => {}, onProgress = () => {}) {
    this.onLog = onLog;
    this.onProgress = onProgress;
    this.device = null;
    this.rxQueue = [];
    this.rxWaiters = [];
    this.boundInputHandler = this._handleInputReport.bind(this);
  }

  /** 检查当前浏览器是否支持 WebHID */
  static isSupported() {
    return typeof navigator !== "undefined" && "hid" in navigator;
  }

  /** 处理来自 HID 设备的输入报告 */
  _handleInputReport(event) {
    const data = new Uint8Array(
      event.data.buffer,
      event.data.byteOffset,
      event.data.byteLength
    );
    const copy = new Uint8Array(data);
    if (this.rxWaiters.length > 0) {
      const resolve = this.rxWaiters.shift();
      resolve(copy);
    } else {
      this.rxQueue.push(copy);
    }
  }

  /** 请求用户选择并打开 STC USB Writer HID 设备 */
  async requestAndOpen() {
    if (!Stc8WebHidFlasher.isSupported()) {
      throw new Error("WebHID is not supported. Please use Chrome or Edge over HTTPS.");
    }

    const devices = await navigator.hid.requestDevice({
      filters: [{ vendorId: STC_VID, productId: STC_PID }]
    });

    if (!devices || devices.length === 0) {
      throw new Error("No STC USB Writer device selected.");
    }

    this.device = devices[0];
    if (!this.device.opened) {
      await this.device.open();
    }
    this.rxQueue = [];
    this.rxWaiters = [];
    this.device.addEventListener("inputreport", this.boundInputHandler);
    this.onLog(`USB HID opened: ${this.device.productName || "STC USB Writer"} (VID 0x34BF / PID 0x1001)`);
  }

  /** 关闭 HID 设备 */
  async close() {
    if (this.device) {
      this.device.removeEventListener("inputreport", this.boundInputHandler);
      try {
        if (this.device.opened) {
          await this.device.close();
        }
      } catch (_) {
        // 芯片复位断开时 close 可能抛出异常，安全忽略
      }
      this.device = null;
    }
  }

  /** 发送一帧 STC ISP 协议数据（自动按 64 字节分包补零） */
  async transmit(payload) {
    const size = payload.length + 6;
    let parity = STC_TX_CODE + ((size >> 8) & 0xff) + (size & 0xff);
    for (let i = 0; i < payload.length; i++) {
      parity += payload[i];
    }

    const frame = new Uint8Array(payload.length + 8);
    frame[0] = STC_PREFIX;
    frame[1] = STC_PREFIX ^ 0xff;
    frame[2] = STC_TX_CODE;
    frame[3] = (size >> 8) & 0xff;
    frame[4] = size & 0xff;
    frame.set(payload, 5);
    frame[5 + payload.length] = (parity >> 8) & 0xff;
    frame[6 + payload.length] = parity & 0xff;
    frame[7 + payload.length] = STC_SUFFIX;

    // 按 64 字节 HID 报告分包发送，不足补 0x00
    for (let offset = 0; offset < frame.length; offset += STC_HID_SIZE) {
      const packet = new Uint8Array(STC_HID_SIZE);
      packet.set(frame.subarray(offset, Math.min(offset + STC_HID_SIZE, frame.length)));
      await this.device.sendReport(0x00, packet);
    }
  }

  /** 等待接收一包 64 字节 HID 回复并校验帧头与校验和 */
  async receive(timeoutMs = 2000) {
    let reply;
    if (this.rxQueue.length > 0) {
      reply = this.rxQueue.shift();
    } else {
      reply = await new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          const idx = this.rxWaiters.indexOf(onData);
          if (idx !== -1) this.rxWaiters.splice(idx, 1);
          reject(new Error("Timed out waiting for MCU response. Check USB connection and bootloader mode."));
        }, timeoutMs);

        const onData = (data) => {
          clearTimeout(timer);
          resolve(data);
        };
        this.rxWaiters.push(onData);
      });
    }

    if (
      reply.length < 8 ||
      reply[0] !== STC_PREFIX ||
      reply[1] !== (STC_PREFIX ^ 0xff) ||
      reply[2] !== STC_RX_CODE
    ) {
      throw new Error("Invalid response prefix from MCU.");
    }

    const size = (reply[3] << 8) | reply[4];
    if (size < 7 || size + 2 > reply.length) {
      throw new Error(`Invalid response packet size (${size}).`);
    }

    const data = reply.subarray(5, size - 1);
    const check = (reply[size - 1] << 8) | reply[size];
    let parity = STC_RX_CODE + ((size >> 8) & 0xff) + (size & 0xff);
    for (let i = 0; i < data.length; i++) {
      parity += data[i];
    }

    if ((parity & 0xffff) !== check || reply[size + 1] !== STC_SUFFIX) {
      throw new Error("Checksum verification failed on MCU response.");
    }

    return data;
  }

  /** 握手并识别芯片型号、Bootloader 版本与当前 IRC 频率 */
  async connect() {
    this.onLog("Handshaking with STC USB bootloader...");
    await this.transmit([STC_CMD_INIT]);
    const reply = await this.receive(2500);

    if (reply.length < 23) {
      throw new Error(`Unexpected INIT response length (${reply.length} bytes).`);
    }

    const chipId = (reply[20] << 8) | reply[21];
    const known = KNOWN_DEVICES[chipId];
    const chipName = known
      ? known.name
      : `AI8H / STC8H (ID 0x${chipId.toString(16).toUpperCase().padStart(4, "0")})`;
    const flashSize = known ? known.flashSize : 65024;

    const verMajor = reply[17] >> 4;
    const verMinor = reply[17] & 0x0f;
    const verPatch = reply[22] & 0x0f;
    const verChar = String.fromCharCode(reply[18]);
    const chipVer = `${verMajor}.${verMinor}.${verPatch}${verChar}`;

    const fosc =
      ((reply[1] << 24) >>> 0) |
      (reply[2] << 16) |
      (reply[3] << 8) |
      reply[4];
    const foscStr = fosc === 0xffffffff ? "Untrimmed" : `${(fosc / 1e6).toFixed(3)} MHz`;

    this.onLog(
      `Detected MCU: ${chipName} | Bootloader v${chipVer} | IRC: ${foscStr}`,
      "ok"
    );

    // 执行虚拟波特率协商（STC HID 协议固定步骤）
    await this.transmit([STC_CMD_BAUD_SET, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x80]);
    await this.receive(2000);
    await this.transmit([STC_CMD_BAUD_CHECK, 0x00, 0x00, STC_BREAK, STC_BREAK ^ 0xff]);
    await this.receive(2000);

    return { chipId, chipName, chipVer, foscStr, flashSize };
  }

  /** 擦除芯片 Flash（不修改用户 EEPROM 和出厂 Option 字节） */
  async erase() {
    this.onLog("Erasing MCU flash memory...");
    await this.transmit([STC_CMD_ERASE, 0x00, 0x00, STC_BREAK, STC_BREAK ^ 0xff]);
    const reply = await this.receive(10000);
    if (reply.length < 1 || reply[0] !== STC_CMD_ERASE) {
      throw new Error("Flash erase failed.");
    }
    this.onLog("Flash erased successfully.", "ok");
  }

  /** 按 128 字节分页写入固件数据 */
  async writeFlash(image, flashSize) {
    if (image.length > flashSize) {
      throw new Error(`Firmware size (${image.length} B) exceeds MCU flash (${flashSize} B).`);
    }

    // 向上对齐至 128 字节页边界，剩余补 0xFF
    const paddedLen = Math.ceil(image.length / STC_PAGE_SIZE) * STC_PAGE_SIZE;
    const padded = new Uint8Array(paddedLen);
    padded.fill(0xff);
    padded.set(image, 0);

    this.onLog(`Flashing ${image.length} bytes (${paddedLen / STC_PAGE_SIZE} pages)...`);
    let cmd = STC_CMD_WRITE;

    for (let offset = 0; offset < paddedLen; offset += STC_PAGE_SIZE) {
      const block = new Uint8Array(5 + STC_PAGE_SIZE);
      block[0] = cmd;
      block[1] = (offset >> 8) & 0xff;
      block[2] = offset & 0xff;
      block[3] = STC_BREAK;
      block[4] = STC_BREAK ^ 0xff;
      block.set(padded.subarray(offset, offset + STC_PAGE_SIZE), 5);

      await this.transmit(block);
      const reply = await this.receive(3000);
      if (reply.length < 1 || reply[0] !== STC_CMD_WRITE_CONT) {
        throw new Error(`Write failed at address 0x${offset.toString(16).padStart(4, "0")}.`);
      }

      cmd = STC_CMD_WRITE_CONT;
      const percent = Math.round(((offset + STC_PAGE_SIZE) / paddedLen) * 100);
      this.onProgress(Math.min(percent, 100));
    }

    this.onLog(`Successfully wrote ${image.length} bytes. Factory option bytes preserved.`, "ok");
  }

  /** 退出下载模式并自动复位运行新固件 */
  async exitAndReset() {
    this.onLog("Rebooting MCU into application mode...");
    try {
      await this.transmit([STC_CMD_EXIT]);
    } catch (_) {
      // 芯片收到退出命令后可能立即断开 USB，属于正常现象
    }
    await this.close();
  }

  /** 完整一键烧录流程 */
  async flashFirmware(image) {
    this.onProgress(0);
    try {
      await this.requestAndOpen();
      const info = await this.connect();
      await this.erase();
      await this.writeFlash(image, info.flashSize);
      await this.exitAndReset();
      this.onProgress(100);
      this.onLog("Firmware update complete! Your device is now running the new firmware.", "ok");
      return info;
    } catch (err) {
      await this.close();
      throw err;
    }
  }
}
