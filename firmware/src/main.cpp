// FMV EPI RFID handheld reader firmware.
// BLE Nordic UART Service, one JSON object per line (see ARCHITECTURE.md §5):
//   app -> reader: {"c":"info"} {"c":"inv","ms":1000,"dbm":26,"tid":false} {"c":"write","tid":..,"epc":..,"pwd":"8 hex","dbm":12,"lock":true}
//                  {"c":"pwr","dbm":20} {"c":"mock","n":2} (mock build only). Any command may carry "q", echoed back.
//   reader -> app: {"e":"info",..} {"e":"tag","epc":..,"tid":..,"rssi":..} {"e":"done","n":k} {"e":"wrote","ok":..}
//                  {"e":"err","m":..} {"e":"btn","s":1}
#include <Arduino.h>
#include <ArduinoJson.h>
#include <NimBLEDevice.h>
#include "rfid.h"

#ifdef MOCK_READER
void mockSetField(int n);
#endif

static const char* NUS_SVC = "6E400001-B5A3-F393-E0A9-E50E24DCCA9E";
static const char* NUS_RX = "6E400002-B5A3-F393-E0A9-E50E24DCCA9E";
static const char* NUS_TX = "6E400003-B5A3-F393-E0A9-E50E24DCCA9E";
static const int PIN_BTN = D3;               // trigger button to GND (optional)
static const uint32_t IDLE_OFF_MS = 3000;    // R200 off after this much idle time

static Rfid* rfid;
static NimBLEServer* server;
static NimBLECharacteristic* txChar;
static QueueHandle_t lineQueue;              // complete command lines from BLE callback -> loop()
static uint32_t lastUse = 0;
static bool rfOn = false;
static volatile uint16_t gMtu = 23;          // negotiated ATT MTU

struct Line { char s[384]; };

// ---------- BLE ----------
static void sendLine(JsonDocument& doc) {
  String out;
  serializeJson(doc, out);
  out += '\n';
  Serial.print("> "); Serial.print(out);
  if (!server || server->getConnectedCount() == 0) return;
  size_t mtu = gMtu > 23 ? gMtu - 3 : 20;
  for (size_t i = 0; i < out.length(); i += mtu) {
    String chunk = out.substring(i, (unsigned)std::min((size_t)out.length(), i + mtu));
    txChar->setValue((const uint8_t*)chunk.c_str(), chunk.length());
    txChar->notify();
    delay(4);
  }
}

class RxCallbacks : public NimBLECharacteristicCallbacks {
  String buf;
  void onWrite(NimBLECharacteristic* c, NimBLEConnInfo&) override {
    NimBLEAttValue v = c->getValue();
    for (size_t i = 0; i < v.length(); i++) {
      char ch = (char)v.data()[i];
      if (ch == '\n') {
        Line l; strncpy(l.s, buf.c_str(), sizeof l.s - 1); l.s[sizeof l.s - 1] = 0;
        xQueueSend(lineQueue, &l, 0);
        buf = "";
      } else if (buf.length() < 380) buf += ch;
    }
  }
};

class ServerCallbacks : public NimBLEServerCallbacks {
  void onConnect(NimBLEServer*, NimBLEConnInfo& info) override { gMtu = info.getMTU(); Serial.println("BLE connected"); }
  void onMTUChange(uint16_t mtu, NimBLEConnInfo&) override { gMtu = mtu; Serial.printf("MTU %u\n", mtu); }
  void onDisconnect(NimBLEServer*, NimBLEConnInfo&, int) override {
    gMtu = 23;
    Serial.println("BLE disconnected");
    NimBLEDevice::startAdvertising();
  }
};

static void startBle() {
  uint64_t mac = ESP.getEfuseMac();             // last two bytes give a short unique name
  char name[20];
  snprintf(name, sizeof name, "FMV-RFID-%02X%02X", (unsigned)((mac >> 32) & 0xFF), (unsigned)((mac >> 40) & 0xFF));
  NimBLEDevice::init(name);
  NimBLEDevice::setMTU(247);
  server = NimBLEDevice::createServer();
  server->setCallbacks(new ServerCallbacks());
  auto svc = server->createService(NUS_SVC);
  auto rx = svc->createCharacteristic(NUS_RX, NIMBLE_PROPERTY::WRITE | NIMBLE_PROPERTY::WRITE_NR);
  rx->setCallbacks(new RxCallbacks());
  txChar = svc->createCharacteristic(NUS_TX, NIMBLE_PROPERTY::NOTIFY);
  svc->start();
  auto adv = NimBLEDevice::getAdvertising();
  adv->setName(name);
  adv->addServiceUUID(NUS_SVC);
  adv->enableScanResponse(true);
  adv->start();
  Serial.printf("Advertising as %s\n", name);
}

// ---------- commands ----------
static void ensureOn(int dbm) {
  if (!rfOn) { rfid->powerOn(); rfOn = true; }
  if (dbm > 0) rfid->setPower(dbm);
  lastUse = millis();
}

static void reply(JsonDocument& in, JsonDocument& out) {
  if (in["q"].is<int>()) out["q"] = in["q"];
  sendLine(out);
}

static void handle(const char* line) {
  JsonDocument in, out;
  if (deserializeJson(in, line)) { out["e"] = "err"; out["m"] = "bad json"; sendLine(out); return; }
  String c = in["c"] | "";

  if (c == "info") {
    ensureOn(0);
    out["e"] = "info"; out["fw"] = FW_VERSION; out["r200"] = rfid->version(); out["region"] = "EU";
#ifdef MOCK_READER
    out["mock"] = true;
#endif
    reply(in, out);
  } else if (c == "pwr") {
    ensureOn(0);
    bool ok = rfid->setPower(in["dbm"] | 26);
    out["e"] = ok ? "ok" : "err"; if (!ok) out["m"] = "set power failed";
    reply(in, out);
  } else if (c == "inv" || c == "read") {
    ensureOn(in["dbm"] | 26);
    auto tags = rfid->inventory(constrain((int)(in["ms"] | 1000), 100, 10000), in["tid"] | false);
    for (auto& t : tags) {
      JsonDocument d; d["e"] = "tag"; d["epc"] = t.epc; if (t.tid.length()) d["tid"] = t.tid; d["rssi"] = t.rssi;
      reply(in, d);
    }
    out["e"] = "done"; out["n"] = tags.size();
    reply(in, out);
  } else if (c == "write") {
    ensureOn(in["dbm"] | 12);
    String tid = in["tid"] | "", epc = in["epc"] | "", pw = in["pwd"] | "";
    if (!tid.length() || epc.length() != 24 || pw.length() != 8) { out["e"] = "err"; out["m"] = "write needs tid, epc (24 hex), pwd (8 hex)"; reply(in, out); return; }
    // safety: exactly one tag in the field, and it is the one asked for
    auto seen = rfid->inventory(300, true);
    out["e"] = "wrote";
    if (seen.size() != 1 || seen[0].tid != tid) {
      out["ok"] = false; out["step"] = "select";
      out["m"] = seen.empty() ? "no tag" : seen.size() > 1 ? String(seen.size()) + " tags in field" : "different tag in field";
    } else {
      auto r = rfid->writeTag(tid, epc, strtoul(pw.c_str(), nullptr, 16), in["lock"] | true);
      out["ok"] = r.ok;
      if (r.ok) { out["epc"] = epc; out["locked"] = r.locked; } else { out["step"] = r.step; out["m"] = r.msg; }
    }
    reply(in, out);
#ifdef MOCK_READER
  } else if (c == "mock") {
    mockSetField(in["n"] | 1);
    out["e"] = "ok"; reply(in, out);
#endif
  } else {
    out["e"] = "err"; out["m"] = "unknown command"; reply(in, out);
  }
  lastUse = millis();
}

// ---------- main ----------
void setup() {
  Serial.begin(115200);
  pinMode(PIN_BTN, INPUT_PULLUP);
  lineQueue = xQueueCreate(4, sizeof(Line));
  rfid = makeReader();
  rfid->begin();
  startBle();
}

void loop() {
  Line l;
  if (xQueueReceive(lineQueue, &l, pdMS_TO_TICKS(10)) == pdTRUE) { Serial.printf("< %s\n", l.s); handle(l.s); }

  // USB serial accepts the same commands (handy for bench tests)
  static String ser;
  while (Serial.available()) {
    char ch = Serial.read();
    if (ch == '\n' || ch == '\r') { if (ser.length()) handle(ser.c_str()); ser = ""; }
    else if (ser.length() < 380) ser += ch;
  }

  // trigger button: debounce, report press/release
  static int last = HIGH; static uint32_t tChange = 0;
  int b = digitalRead(PIN_BTN);
  if (b != last && millis() - tChange > 30) {
    last = b; tChange = millis();
    JsonDocument d; d["e"] = "btn"; d["s"] = b == LOW ? 1 : 0; sendLine(d);
  }

  if (rfOn && millis() - lastUse > IDLE_OFF_MS) { rfid->powerOff(); rfOn = false; }
}
