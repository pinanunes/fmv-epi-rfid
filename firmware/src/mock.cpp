// Mock reader for a bare XIAO: a few virtual tags, so the app and BLE link can be tested
// before the YRM100 arrives. Command {"c":"mock","n":k} puts k tags in the field (0-3).
#ifdef MOCK_READER
#include "rfid.h"

namespace {
struct VTag { String tid, epc; uint32_t pwd; bool locked; };

class Mock : public Rfid {
 public:
  bool begin() override {
    tags_ = {
      {"E2801191A5030060000000A1", "E2806894000000000000A1A1", 0, false},
      {"E2801191A5030060000000A2", "E2806894000000000000A2A2", 0, false},
      {"E2801191A5030060000000A3", "3034257BF7194E4000001A85", 0, false},  // foreign tag
    };
    return true;
  }
  void powerOn() override {}
  void powerOff() override {}
  bool setPower(int) override { return true; }
  String version() override { return "MOCK"; }
  std::vector<TagSeen> inventory(uint32_t ms, bool withTid) override {
    delay(min<uint32_t>(ms, 500));
    std::vector<TagSeen> out;
    for (int i = 0; i < inField && i < (int)tags_.size(); i++) out.push_back({tags_[i].epc, withTid ? tags_[i].tid : "", -45 - i * 7});
    return out;
  }
  WriteResult writeTag(const String& tid, const String& epc, uint32_t pwd, bool lock) override {
    delay(400);
    for (auto& t : tags_) if (t.tid == tid) {
      if (t.locked && t.pwd != pwd) return {false, "write_epc", "wrong access password (0x16)", false};
      t.epc = epc; t.pwd = pwd; t.locked = lock;
      return {true, "", "", lock};
    }
    return {false, "select", "tag not found", false};
  }
  int inField = 1;
 private:
  std::vector<VTag> tags_;
};
}  // namespace

static Mock* gMock = nullptr;
Rfid* makeReader() { return gMock = new Mock(); }
void mockSetField(int n) { if (gMock) gMock->inField = constrain(n, 0, 3); }
#endif
