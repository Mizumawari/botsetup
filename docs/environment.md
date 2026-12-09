# 実行環境の知見 — 常駐 VM で Bot を回すときの癖と対策

常駐エージェントが動く VM（仮想マシン）環境で、実際に踏んだ癖と、その対策をまとめたものです。どれも「ドキュメントには書いていないが、踏むと半日溶ける」類のものなので、環境を移すとき・新しい担当が入るときの初期確認リストとして使います。認証情報の値は書きません（保管場所と扱いだけを書きます）。

## 永続するのはホームディレクトリだけ

- VM のシステム層（apt で入れたパッケージ、システムサービス、`/opt` 等）は **VM の交換で消える**。残るのはホームディレクトリ（`~`）だけ
- したがって、長期的に要るもの（SDK、データベース、CLI ツール）はすべて `~/workspace/` 配下にユーザーローカルで入れ、サービスは必要時にスクリプトで起動する形にする。「以前 apt で入れたはず」は当てにしない
- `/tmp` は小さい tmpfs（約512MB）で、大きな展開・インストールでは溢れる。大きな作業では `TMPDIR=~/bigtmp` のようにホーム配下へ逃がす。また `/tmp` のファイルはコマンド実行の合間に消えることもあるので、後で要るものは置かない

## ネットワークの出口はプロキシ経由のみ

- 直接の外向き接続は失敗する。シェル系ツールが通るのは `HTTP(S)_PROXY` 環境変数が出口プロキシ（`hatch-egress-proxy:3128`、認証なし形式で可）を指しているため
- 環境変数のプロキシを無視するプログラムには、個別にプロキシ設定が要る
- 出口では TLS が傍受されていて、傍受 CA のバンドルが `/run/hatch/egress-tls/ca-bundle.pem` に置かれる。OS の CA ストアを使うクライアントは通るが、**証明書ルートを自前に持つクライアント（rustls / webpki 系）は検証に失敗する**。カスタム CA を渡せるか、検証を緩める設定があるかを確認すること

## 言語ランタイム固有の癖

- **.NET**：デュアルモードソケットが IPv6 経由でプロキシに吸われ、REST 呼び出しがタイムアウトし、`dotnet test` がテストホストの localhost 通信で固まる。対策は環境変数 `DOTNET_SYSTEM_NET_DISABLEIPV6=1`（実測済み）

## Git over SSH

SSH 経由の git は、鍵・known_hosts・プロキシコマンドをすべて明示する形が安定する：

```sh
GIT_SSH_COMMAND='ssh -i /home/hatch/.ssh/id_ed25519 -o UserKnownHostsFile=/home/hatch/.ssh/known_hosts -o StrictHostKeyChecking=accept-new -o ProxyCommand="nc -X connect -x hatch-egress-proxy:3128 %h %p"'
```

- `~/.ssh/config` の中に `ProxyCommand` を書く形は、このプロキシでは接続リセットを受けた。設定ファイルに頼らず、コマンドごとに明示する
- systemd ユニットファイルの中では `%h` / `%p` が systemd の specifier と解釈される。`%%h` / `%%p` とエスケープしないと ssh に壊れた値が渡る
- 実装担当（Bot）が作業ブランチ（例：`claude-vm/*`）へ切り替えていることがある。commit 前に `git branch --show-current` を確認し、push 後は `git ls-remote origin refs/heads/<branch>` で到達を検証してから「push 済み」と報告する（push の終了コード 0 は、未移動ブランチの no-op でも返る）

## Bot CLI の置き場所と、ヘッドレス実行の癖

CLI 群は VM 交換で消えないよう、ホーム配下に置く：

| CLI | 置き場所 | 認証状態 |
|---|---|---|
| Claude Code / Gemini CLI / Codex | `~/workspace/tools/node_modules/.bin/`（`claude` / `gemini` / `codex`） | `~/.claude` / `~/.gemini` / `~/.codex`。ログインは持ち主の一回操作 |
| Grok Build CLI | `~/.grok/bin/grok`（フルパスで呼ぶ。`/usr/local/bin` のシンボリックリンクは VM 交換で消える） | デバイスコードでのログイン、または API キー |

ヘッドレス実行（`-p` や `exec`）は、対話前提の承認や入力待ちで固まるのが常で、CLI ごとに対策が違う：

- **Claude Code**：素の `claude -p` はツール承認待ちで固まる。`--dangerously-skip-permissions` は root 実行だと安全理由で拒否されるが、**`IS_SANDBOX=1` を付けて起動すると通る**（実測済み）。あわせて、短時間の利用枠（5時間枠）の上限に当たることがあるので、大口の委譲は枠の残りに注意する
- **Codex**：git リポジトリの外では `--skip-git-repo-check` がないと拒否・固着する。stdin を閉じないと入力待ちになるので、`< /dev/null` で起動する
- **Grok**：ヘッドレス実行ではファイル書き込みの承認が取れない。成果物は標準出力に出させて、呼び出し側のシェルでファイルに保存する
- **Gemini CLI の Google（OAuth）ログインはこの環境では使えない**：個人向けの提供形態の変更に加え、出口プロキシ経由では Google のトークン検証エンドポイントが HTTP 411 を返し、キャッシュ済み資格情報が検証を通らない。使うなら API キー経由か、後継 CLI（Antigravity）を使う
- **Antigravity CLI**：アクセストークンは約1時間で切れて自動更新される。長時間空けた後の初回ヘッドレス実行は、更新の谷間に当たって認証エラー（authentication required）になりうる。使用前に疎通確認を1回挟むと安定する（再ログインは不要なことが多い）

## 自前ホストの検索（RustXNG）の常駐

[検索基盤](search.md) の RustXNG は、`~/workspace/rustxng/` に置き、systemd サービスとして常駐させる：

- 設定はカレントディレクトリから自動では読まれない。起動時に `-c settings.toml` を明示する
- この環境向けの調整：出口プロキシを指定、証明書検証は傍受 CA が webpki ルートに無いため `verify = false`、HTTP/2 は無効化、タイムアウトは短め（エンジン側の失敗は一定時間の自動停止として吸収される）
- systemd ユニットの原本は `~/workspace/rustxng/` に置き、`/etc/systemd/system/` へのコピーは VM 交換で消える前提で、再インストール手順（コピー → daemon-reload → enable --now）を残しておく。手動起動用の `start.sh` もフォールバックとして置く
- 死活は定期チェック（watchdog）で監視し、落ちていたら自動復旧する。復旧の通知は「復旧したとき」だけに絞る

関連：[検索基盤](search.md)／[AI エージェントの協調運用](agent-operating-model.md)／[関連リポジトリの内容](repositories.md)。
