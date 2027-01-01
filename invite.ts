// 等待页邀请复制逻辑（独立站版）。
// 独立站是顶层网页，当前页面地址就是可分享的游戏链接，
// 直接拼上 ?room=房间码，同学点开会自动填好房间码。

export interface InviteCopy {
  /** 实际写入剪贴板的内容（完整邀请链接） */
  text: string;
  buttonLabel: string;
  copiedLabel: string;
  /** 按钮下方给创建者看的说明 */
  hint: string;
}

export function buildInviteLink(currentUrl: string, roomCode: string): string {
  const url = new URL(currentUrl);
  url.search = "";
  url.hash = "";
  url.searchParams.set("room", roomCode.toUpperCase());
  return url.toString();
}

export function buildInviteCopy(opts: { currentUrl: string; roomCode: string }): InviteCopy {
  return {
    text: buildInviteLink(opts.currentUrl, opts.roomCode),
    buttonLabel: "复制邀请链接",
    copiedLabel: "已复制邀请链接",
    hint: "把链接发给同学，他点开后会自动填好房间码，填好玩家代号就能加入对战。",
  };
}
