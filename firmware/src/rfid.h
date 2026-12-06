// Common interface for the real R200 driver and the mock reader.
#pragma once
#include <Arduino.h>
#include <vector>

struct TagSeen {
  String epc;   // hex, upper case
  String tid;   // hex, empty if not read
  int rssi;     // dBm
};

struct WriteResult {
  bool ok;
  const char* step;  // where it failed: power, select, write_epc, write_pwd, verify, lock
  String msg;
  bool locked;
};

class Rfid {
 public:
  virtual ~Rfid() {}
  virtual bool begin() = 0;
  virtual void powerOn() = 0;
  virtual void powerOff() = 0;
  virtual bool setPower(int dbm) = 0;
  virtual String version() = 0;
  // inventory for `ms`, deduplicated by EPC; optionally reads each tag's TID
  virtual std::vector<TagSeen> inventory(uint32_t ms, bool withTid) = 0;
  // safe write: select by TID, write PC+EPC, access password, read back, lock
  virtual WriteResult writeTag(const String& tid, const String& epc, uint32_t pwd, bool lock) = 0;
};

Rfid* makeReader();
