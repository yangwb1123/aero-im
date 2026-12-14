//! Opt-in control for a single public live selection on an original socket.

use std::sync::OnceLock;

use super::direct_call;

mod watch;
pub(super) use watch::SocketWatch;
pub(super) const HEARTBEAT_INTERVAL: std::time::Duration = std::time::Duration::from_secs(10);

pub(super) fn capabilities(direct: bool, group: bool, enabled: bool) -> &'static [&'static str] {
    static WITH_PUBLIC_LIVE: OnceLock<[Vec<&'static str>; 4]> = OnceLock::new();
    if !enabled {
        return direct_call::capabilities(direct, group);
    }
    let index = usize::from(direct) | (usize::from(group) << 1);
    &WITH_PUBLIC_LIVE.get_or_init(|| {
        std::array::from_fn(|flags| {
            let mut values = direct_call::capabilities(flags & 1 != 0, flags & 2 != 0).to_vec();
            values.push("public_live_view_v1");
            values
        })
    })[index]
}
