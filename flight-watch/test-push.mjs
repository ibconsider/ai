#!/usr/bin/env node
import { notifyAllChannels } from "./lib/notify-all.mjs";

const result = await notifyAllChannels({
  title: "✈️ 機票監控測試推播",
  message: [
    "這是手動「只測推播」模式，沒有查機票。",
    "請看 Discord（不是 Gmail）。要查價請再跑一次，並關掉 test_push。",
    "若 iPhone 靜音鍵開著仍聽到聲音，代表 Critical／Pushover／ntfy 設定成功；Discord 在靜音下通常不響。",
  ].join("\n"),
  clickUrl: "https://github.com/ibconsider/ai/issues?q=label%3Aflight-alert",
  priority: "urgent",
});

console.log(JSON.stringify(result, null, 2));

if (!result.sent.length) {
  console.error(
    "\n沒有任何手機管道送出。靜音鍵仍要響請設：\n" +
      "- PUSHOVER_API_TOKEN + PUSHOVER_USER_KEY（最穩）\n" +
      "- 或 NTFY_TOPIC（iOS 開 Critical Alerts）\n" +
      "Discord 可留著看訊息，但靜音鍵開著通常沒鈴聲。"
  );
  process.exit(1);
}

console.log("OK — sent via:", result.sent.join(", "));
