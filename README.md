# multitrack-relay

RTMP を 1 本受信し、配信先ごとに好きな形で送り直すローカルリレーです。GUI はブラウザで開きます。

- **Twitch 自動** — Enhanced Broadcasting。ストリームキーから Twitch の自動構成 API (GetClientConfiguration) で画質の段と接続先を取得し、マルチトラック Enhanced RTMP で送ります
- **マルチトラック (手動)** — 解像度・fps・ビットレートの段を自分で決めて送ります (1 段だけなら普通の再エンコード)
- **そのまま転送** — 再エンコードなしで転送 (YouTube など)

配信先はいくつでも登録でき、スイッチを入れたものだけが受信開始に合わせて自動で始まります。

## 必要なもの

- Node.js 20 以上 (npm パッケージの追加インストールは不要)
- ffmpeg 8.0 以上 (FLV のマルチトラック書き出しに必要)。PATH にあるか、GUI の「受信設定」でパスを指定

## 使い方

```
node server.js
```

1. ブラウザで http://127.0.0.1:8088 を開く
2. OBS の「配信」でサービスを「カスタム」にし、画面に出ているサーバーとストリームキーを入れる
3. 「＋ 配信先を追加」で配信先を登録してスイッチを入れる
4. OBS で配信開始

設定は `config.json` に保存されます (ストリームキーを含むので共有しないでください)。

## 仕組み

```
OBS ──RTMP──> ffmpeg (listen, 無変換) ──MPEG-TS──> Node が分配
                                                    ├─ ffmpeg -c copy ──────────────> 配信先 A
                                                    └─ ffmpeg (N 段エンコード) ─FLV─> BPM 挿入 ─> ffmpeg -c copy ─> 配信先 B
```

- 主トラックは通常の RTMP 映像パケット、2 本目以降は Enhanced RTMP の Multitrack (OneTrack) パケット
- 全トラックのキーフレーム (IDR) は同じ時刻に揃えます
- BPM (TS / SM / ERM の SEI) を全トラックの各 IDR 直前に挿入します (`lib/bpm.js`)

## テスト

```
node test/bpm.test.js
```
