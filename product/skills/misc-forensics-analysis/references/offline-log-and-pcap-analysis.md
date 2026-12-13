---
description: 本地日誌時間線整理與離線 libpcap 以 struct 解析統計時
---
# 離線日誌與封包擷取檔分析（Offline Log & PCAP Analysis）

## 1. 技術特徵與適用條件

- **適用**：材料是本地日誌或帶時間戳的紀錄檔（syslog、應用程式日誌、CSV／JSON Lines 事件），需要解析欄位、排序事件、核對檔案時間與 Hash；或是標準 libpcap 封包擷取檔（前 4 位元組 `D4 C3 B2 A1` 小端序或 `A1 B2 C3 D4` 大端序，奈秒版為 `4D 3C B2 A1`／`A1 B2 3C 4D`），需要統計封包數、協定分佈與位元組數。
- **排除**：不主動擷取任何網路流量，只分析題目提供或自行合成的離線檔案；日誌中的編碼片段改讀 `file-format-and-encoding.md`；封包或日誌被包在歸檔內時先讀 `archive-and-metadata-analysis.md`。
- **先回答的三個問題**：(1) 時間戳格式、時區與精度；(2) 事件排序依據是時間、序號還是檔案順序；(3) 封包檔是 libpcap 還是 pcapng，鏈路層類型為何。

## 2. 核心原理與工具能力邊界

- **工具現況**：工具映像**未安裝** `tshark`、`tcpdump`、`editcap`、`capinfos`、`scapy`、`dpkt`、`pyshark`；不要呼叫這些工具，也不要在工作區安裝。封包解析一律用 Python 標準庫 `struct` 做確定性解析；日誌用 `re`、`csv`、`json`、`datetime`。
- **libpcap 結構**：全域檔頭 24 位元組（`magic`、`version_major`、`version_minor`、`thiszone`、`sigfigs`、`snaplen`、`network`）；每筆記錄頭 16 位元組（`ts_sec`、`ts_usec`、`incl_len`、`orig_len`），之後接 `incl_len` 位元組資料。端序由 magic 決定（`<` 或 `>`），`network == 1` 表示 Ethernet。
- **協定分類**：Ethernet 頭 14 位元組，EtherType `0x0800` 為 IPv4；IPv4 頭長為 `(byte0 & 0x0F) * 4`，協定欄位在偏移 9：`1` ICMP、`6` TCP、`17` UDP；TCP／UDP 前 4 位元組為來源與目的埠。
- **已知限制**：pcapng（magic `0A 0D 0D 0A`，以區塊組成）只做結構識別與區塊型別列舉，不在此實作完整解析；IPv6、VLAN、分片重組、TCP 串流重組、應用層協定解析與加密流量解密均不在能力範圍內，遇到時記錄為缺口。
- **日誌時間**：統一轉為 UTC 的 `datetime` 後排序；只有本地時間且無時區資訊時，結論要註明假設的時區。檔案修改時間以 `os.stat` 讀取，與日誌內時間分開記錄。

## 3. 常見誤判與反例

- **檔案順序 ≠ 時間順序**：多來源合併或輪替的日誌常亂序；以解析後的時間排序，時間相同時保留原始行號作次序。
- **時間戳格式相同 ≠ 時區相同**：不同來源可能混用 UTC 與本地時間；排序前先確認。
- **檔案修改時間 ≠ 事件時間**：複製、解壓或下載都會改變檔案時間，只作完整性輔助證據。
- **`incl_len < orig_len` ≠ 檔案損壞**：表示擷取時被 `snaplen` 截斷，統計時要區分擷取位元組與原始位元組。
- **記錄頭後資料不足 ≠ 可以忽略**：檔案被截斷時，最後一筆不完整記錄應回報為損壞，不計入統計。
- **埠號 ≠ 協定**：常用埠只是慣例，不能據此斷定應用層協定。

## 4. 結果解釋與無害本地功能驗證

- **自寫樣本驗證解析器**：先用純 Python 合成只含保留網段位址的封包檔，確認統計結果與生成值一致，再處理題目材料。

```sh
python3 - <<'EOF'
import struct
def ip(src, dst, proto, payload):
    hdr = struct.pack('!BBHHHBBH4s4s', 0x45, 0, 20 + len(payload), 0, 0, 64, proto, 0,
                      bytes([192, 0, 2, src]), bytes([192, 0, 2, dst]))
    return b'\x00' * 12 + b'\x08\x00' + hdr + payload
pkts = [ip(1, 2, 6, struct.pack('!HH', 40000, 8080) + b'\x00' * 16),
        ip(1, 3, 17, struct.pack('!HHHH', 40001, 5353, 8, 0)),
        ip(2, 1, 1, b'\x08\x00\x00\x00\x00\x01\x00\x01')]
with open('sample.pcap', 'wb') as f:
    f.write(struct.pack('<IHHiIII', 0xa1b2c3d4, 2, 4, 0, 0, 65535, 1))
    for i, p in enumerate(pkts):
        f.write(struct.pack('<IIII', 1700000000 + i, 0, len(p), len(p)) + p)
data = open('sample.pcap', 'rb').read()
magic = data[:4]
end = {b'\xd4\xc3\xb2\xa1': '<', b'\xa1\xb2\xc3\xd4': '>'}.get(magic)
assert end, 'not libpcap'
names, counts, total, off = {1: 'ICMP', 6: 'TCP', 17: 'UDP'}, {}, 0, 24
while off < len(data):
    if off + 16 > len(data): raise ValueError('truncated record header')
    _, _, incl, _ = struct.unpack(end + 'IIII', data[off:off + 16]); off += 16
    if off + incl > len(data): raise ValueError('truncated record data')
    frame = data[off:off + incl]; off += incl; total += incl
    if frame[12:14] == b'\x08\x00':
        k = names.get(frame[14 + 9], 'other-ip')
    else:
        k = 'non-ipv4'
    counts[k] = counts.get(k, 0) + 1
print(counts, 'bytes', total)
EOF
```

- **日誌自查**：合成數行亂序、混合時區的日誌，解析後排序並與手寫的預期順序比對。
- **結果解釋**：寫明「封包數、各協定數、擷取位元組總數、時間範圍」與解析器版本；未能分類的封包歸入 `other`／`non-ipv4` 並說明原因，不靠猜測歸類。

## 5. 可複用分析工件與證據綁定

- **時間線**：排序後的事件表（UTC 時間、來源檔、原始行號、事件摘要）與來源檔 SHA-256 一併發布；由 `ctf_job_run` 產生時以 `source="job"` 發布。
- **封包統計**：協定分佈、位元組數與時間範圍以結構化輸出發布，附來源檔 SHA-256。
- **解析腳本**：`struct` 解析腳本與合成樣本驗證結果單獨發布，下一角色可原樣重跑。
- **證據完整性**：結論中每個數字都要能指回來源檔、偏移或行號；檔案時間、Hash 與日誌內時間分欄記錄，不混為一談。
- **缺口記錄**：pcapng 細節、IPv6、串流重組、應用層解析或解密等未支援部分寫成缺口與待驗證項。
