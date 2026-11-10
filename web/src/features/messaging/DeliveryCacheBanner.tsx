import { Show, type JSX } from 'solid-js'

/** Status only; transport/cache ownership stays with the one original WsClient. */
export function DeliveryCacheBanner(props: { state: string; onInitialize: () => void; onRetryStorage: () => void }): JSX.Element {
  return <div class="delivery-cache-banner" role="status" data-cache-state={props.state} hidden={props.state === 'ready'}>
    <Show when={props.state === 'lost'} fallback={<>
      本页消息缓存是易失的；新实例从最近 50 条起步，旧历史可翻页，并非完整恢复。
      <Show when={props.state === 'storage_blocked'}>
        本地消息台账写入失败，已停止连接、确认和发送。正文与原缓存身份仍在本页内存中；请恢复存储空间/权限后重连同一缓存，不要刷新页面或初始化新缓存。
        <button type="button" onClick={props.onRetryStorage}>存储恢复后重连</button>
      </Show>
      <Show when={props.state === 'blocked'}> 网关协商失败，未降级或继续发送。</Show>
      <Show when={props.state === 'limit'}> 此登录的缓存实例或累计房间游标已达 512 上限，已停止续接；不会自动删除其他缓存。需重新登录或等待获批的清理策略。</Show>
    </>}>
      消息缓存已清除，旧实例不能续接或确认消息。初始化新缓存只从最近 50 条起步，旧历史可翻页，并非完整恢复。
      <button type="button" onClick={props.onInitialize}>初始化新消息缓存</button>
    </Show>
  </div>
}
