// Driver for the R200 chip (YRM100 module), UART 115200 8N1.
// Frame: BB | type | cmd | lenH lenL | params | checksum (sum type..params, low byte) | 7E
// type 00 = command, 01 = response, 02 = notice (tag seen during polling).
// Error response: cmd FF, one param = error code (15 = no tag, 16 = access password wrong, 09/10/13 = read/write/lock fail).
#ifndef MOCK_READER
#include "rfid.h"

#define R200_SERIAL Serial1
static const int PIN_TX = D6;   // to R200 RXD
static const int PIN_RX = D7;   // from R200 TXD
static const int PIN_EN = D2;   // R200 EN, high = on [GUESS: check the YRM100 datasheet]

namespace {

struct Frame { uint8_t type = 0, cmd = 0; std::vector<uint8_t> p; };

String toHex(const uint8_t* b, size_t n) {
  static const char* H = "0123456789ABCDEF";
  String s; s.reserve(n * 2);
  for (size_t i = 0; i < n; i++) { s += H[b[i] >> 4]; s += H[b[i] & 15]; }
  return s;
}
std::vector<uint8_t> fromHex(const String& s) {
  std::vector<uint8_t> v;
  for (size_t i = 0; i + 1 < s.length(); i += 2) v.push_back(strtoul(s.substring(i, i + 2).c_str(), nullptr, 16));
  return v;
}
void put32(std::vector<uint8_t>& v, uint32_t x) { v.push_back(x >> 24); v.push_back(x >> 16); v.push_back(x >> 8); v.push_back(x); }
void put16(std::vector<uint8_t>& v, uint16_t x) { v.push_back(x >> 8); v.push_back(x); }

class R200 : public Rfid {
 public:
  bool begin() override {
    pinMode(PIN_EN, OUTPUT);
    digitalWrite(PIN_EN, LOW);
    R200_SERIAL.begin(115200, SERIAL_8N1, PIN_RX, PIN_TX);
    return true;
  }

  void powerOn() override {
    if (on_) return;
    digitalWrite(PIN_EN, HIGH);
    delay(150);                    // module boot [GUESS]
    while (R200_SERIAL.available()) R200_SERIAL.read();
    on_ = true;
    send(0x07, {0x03});            // region: Europe 865-868 MHz
    Frame f; recv(f, 0x07, 300);
    powerDbm_ = -1;
  }
  void powerOff() override { digitalWrite(PIN_EN, LOW); on_ = false; }

  bool setPower(int dbm) override {
    dbm = constrain(dbm, 5, 26);
    if (dbm == powerDbm_) return true;
    send(0xB6, {(uint8_t)((dbm * 100) >> 8), (uint8_t)((dbm * 100) & 0xFF)});
    Frame f;
    bool ok = recv(f, 0xB6, 300) && f.p.size() && f.p[0] == 0x00;
    if (ok) powerDbm_ = dbm;
    return ok;
  }

  String version() override {
    send(0x03, {0x01});
    Frame f;
    if (!recv(f, 0x03, 300) || f.p.size() < 2) return "?";
    return String((const char*)f.p.data() + 1, f.p.size() - 1);
  }

  std::vector<TagSeen> inventory(uint32_t ms, bool withTid) override {
    std::vector<TagSeen> out;
    send(0x27, {0x22, 0xFF, 0xFF});          // multi-poll, up to 65535 rounds
    uint32_t t0 = millis();
    Frame f;
    while (millis() - t0 < ms) {
      if (!readFrame(f, 50)) continue;
      if (f.type == 0x02 && f.cmd == 0x22 && f.p.size() >= 5) {
        // RSSI(1) PC(2) EPC(n) CRC(2)
        int8_t rssi = (int8_t)f.p[0];
        uint16_t pc = (f.p[1] << 8) | f.p[2];
        size_t n = ((pc >> 11) & 0x1F) * 2;
        if (3 + n > f.p.size()) n = f.p.size() - 5;
        String epc = toHex(&f.p[3], n);
        bool dup = false;
        for (auto& t : out) if (t.epc == epc) { dup = true; t.rssi = max(t.rssi, (int)rssi); }
        if (!dup) out.push_back({epc, "", rssi});
      }
    }
    send(0x28, {});                          // stop
    uint32_t t1 = millis();
    while (millis() - t1 < 300) { if (readFrame(f, 50) && f.type == 0x01 && f.cmd == 0x28) break; }
    if (withTid) for (auto& t : out) t.tid = readTidOf(t.epc);
    return out;
  }

  WriteResult writeTag(const String& tid, const String& epcHex, uint32_t pwd, bool lock) override {
    auto tidB = fromHex(tid), epc = fromHex(epcHex);
    if (epc.size() != 12) return {false, "args", "EPC must be 96 bits", false};
    if (!select(0x02, 0, tidB)) return {false, "select", "select by TID failed", false};

    // PC word (EPC length 6 words) + EPC, from word 1 of the EPC bank
    std::vector<uint8_t> data = {0x30, 0x00};
    data.insert(data.end(), epc.begin(), epc.end());
    uint32_t ap = 0;
    uint8_t err = writeMem(ap, 0x01, 1, data);
    if (err) { ap = pwd; err = writeMem(ap, 0x01, 1, data); }   // already locked: use our password
    if (err) return {false, "write_epc", errText(err), false};

    std::vector<uint8_t> pw; put32(pw, pwd);
    err = writeMem(ap, 0x00, 2, pw);                                           // reserved bank, access password
    if (err) return {false, "write_pwd", errText(err), false};

    // EPC changed: the TID select still holds. Read back EPC bank words 2..7
    std::vector<uint8_t> back;
    err = readMem(pwd, 0x01, 2, 6, back);
    if (err || back != epc) return {false, "verify", err ? errText(err) : "read-back differs", false};

    if (lock) {
      // mask+action: kill pwd, access pwd and EPC = password-locked (not permanent)
      std::vector<uint8_t> p; put32(p, pwd); p.push_back(0x0A); p.push_back(0x82); p.push_back(0xA0);
      send(0x82, p);
      Frame f;
      if (!recv(f, 0x82, 800)) return {false, "lock", "no answer", false};
      if (f.cmd == 0xFF) return {false, "lock", errText(f.p.empty() ? 0 : f.p[0]), false};
    }
    return {true, "", "", lock};
  }

 private:
  bool on_ = false;
  int powerDbm_ = -1;

  void send(uint8_t cmd, const std::vector<uint8_t>& p) {
    uint8_t hdr[5] = {0xBB, 0x00, cmd, (uint8_t)(p.size() >> 8), (uint8_t)p.size()};
    uint8_t sum = 0;
    for (int i = 1; i < 5; i++) sum += hdr[i];
    for (auto b : p) sum += b;
    R200_SERIAL.write(hdr, 5);
    if (!p.empty()) R200_SERIAL.write(p.data(), p.size());
    R200_SERIAL.write(sum);
    R200_SERIAL.write(0x7E);
  }

  int readByte(uint32_t deadline) {
    while (!R200_SERIAL.available()) { if (millis() > deadline) return -1; delay(1); }
    return R200_SERIAL.read();
  }

  bool readFrame(Frame& f, uint32_t timeoutMs) {
    uint32_t dl = millis() + timeoutMs;
    int b;
    do { b = readByte(dl); if (b < 0) return false; } while (b != 0xBB);
    uint8_t h[4];
    for (int i = 0; i < 4; i++) { b = readByte(dl + 50); if (b < 0) return false; h[i] = b; }
    size_t len = (h[2] << 8) | h[3];
    if (len > 255) return false;
    f.type = h[0]; f.cmd = h[1]; f.p.assign(len, 0);
    uint8_t sum = h[0] + h[1] + h[2] + h[3];
    for (size_t i = 0; i < len; i++) { b = readByte(dl + 50); if (b < 0) return false; f.p[i] = b; sum += b; }
    int ck = readByte(dl + 50), end = readByte(dl + 50);
    return ck == sum && end == 0x7E;
  }

  // wait for the response to `cmd` (or an error frame), skipping notices
  bool recv(Frame& f, uint8_t cmd, uint32_t timeoutMs) {
    uint32_t dl = millis() + timeoutMs;
    while (millis() < dl) {
      if (!readFrame(f, dl - millis())) continue;
      if (f.type == 0x01 && (f.cmd == cmd || f.cmd == 0xFF)) return true;
    }
    return false;
  }

  // Select param: target S0, action 0, membank (1 = EPC, 2 = TID); ptr in bits
  bool select(uint8_t bank, uint32_t ptrBits, const std::vector<uint8_t>& mask) {
    std::vector<uint8_t> p = {bank};
    put32(p, ptrBits);
    p.push_back(mask.size() * 8);
    p.push_back(0x00);
    p.insert(p.end(), mask.begin(), mask.end());
    send(0x0C, p);
    Frame f;
    if (!recv(f, 0x0C, 300) || f.cmd == 0xFF) return false;
    send(0x12, {0x02});            // send Select before read/write/lock (not before polling)
    return recv(f, 0x12, 300) && f.cmd != 0xFF;
  }

  // returns 0 or the error code
  uint8_t writeMem(uint32_t ap, uint8_t bank, uint16_t wordAddr, const std::vector<uint8_t>& data) {
    std::vector<uint8_t> p; put32(p, ap); p.push_back(bank); put16(p, wordAddr); put16(p, data.size() / 2);
    p.insert(p.end(), data.begin(), data.end());
    send(0x49, p);
    Frame f;
    if (!recv(f, 0x49, 800)) return 0xEE;
    if (f.cmd == 0xFF) return f.p.empty() ? 0xEF : f.p[0];
    return f.p.empty() ? 0 : f.p.back();         // last byte = 00 on success
  }

  uint8_t readMem(uint32_t ap, uint8_t bank, uint16_t wordAddr, uint16_t words, std::vector<uint8_t>& out) {
    std::vector<uint8_t> p; put32(p, ap); p.push_back(bank); put16(p, wordAddr); put16(p, words);
    send(0x39, p);
    Frame f;
    if (!recv(f, 0x39, 800)) return 0xEE;
    if (f.cmd == 0xFF) return f.p.empty() ? 0xEF : f.p[0];
    // UL(1) PC+EPC(UL bytes) data(words*2)
    size_t ul = f.p.empty() ? 0 : f.p[0];
    if (f.p.size() < 1 + ul + words * 2u) return 0xED;
    out.assign(f.p.begin() + 1 + ul, f.p.begin() + 1 + ul + words * 2);
    return 0;
  }

  String readTidOf(const String& epcHex) {
    auto epc = fromHex(epcHex);
    if (!select(0x01, 0x20, epc)) return "";      // EPC starts after CRC+PC (32 bits)
    std::vector<uint8_t> tid;
    if (readMem(0, 0x02, 0, 6, tid)) return "";   // 96-bit TID (Impinj M7xx, most Gen2 chips)
    return toHex(tid.data(), tid.size());
  }

  static String errText(uint8_t e) {
    switch (e) {
      case 0x09: return "read failed (0x09)";
      case 0x10: return "write failed (0x10)";
      case 0x13: return "lock failed (0x13)";
      case 0x15: return "no tag (0x15)";
      case 0x16: return "wrong access password (0x16)";
      case 0xEE: return "no answer from R200";
      default: { char b[24]; snprintf(b, sizeof b, "R200 error 0x%02X", e); return b; }
    }
  }
};

}  // namespace

Rfid* makeReader() { return new R200(); }
#endif
