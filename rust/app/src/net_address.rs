//! Адреса: кто на самом деле прислал запрос и что это за адрес. Правила — из
//! lib/net-address.js.
use std::net::IpAddr;
use std::sync::{LazyLock, RwLock};

/// Cloudflare сам дописывает адрес клиента последним — его узлы как свой прокси
const CLOUDFLARE: &[&str] = &[
    "173.245.48.0/20", "103.21.244.0/22", "103.22.200.0/22", "103.31.4.0/22", "141.101.64.0/18", "108.162.192.0/18",
    "190.93.240.0/20", "188.114.96.0/20", "197.234.240.0/22", "198.41.128.0/17", "162.158.0.0/15", "104.16.0.0/13",
    "104.24.0.0/14", "172.64.0.0/13", "131.0.72.0/22", "2400:cb00::/32", "2606:4700::/32", "2803:f800::/32",
    "2405:b500::/32", "2405:8100::/32", "2a06:98c0::/29", "2c0f:f248::/32",
];

type Net = (IpAddr, u8);
static TRUSTED: LazyLock<RwLock<Vec<Net>>> = LazyLock::new(|| RwLock::new(CLOUDFLARE.iter().filter_map(|r| parse_rule(r)).collect()));

pub fn parse_rule(rule: &str) -> Option<Net> {
    let (a, bits) = match rule.trim().split_once('/') { Some((a, b)) => (a, Some(b)), None => (rule.trim(), None) };
    let ip: IpAddr = a.parse().ok()?;
    let max = if ip.is_ipv4() { 32 } else { 128 };
    let n: u8 = match bits { None => max, Some(b) => b.parse().ok()? };
    (n >= 1 && n <= max).then_some((ip, n))
}

fn contains(net: &Net, ip: &IpAddr) -> bool {
    match (net.0, ip) {
        (IpAddr::V4(a), IpAddr::V4(b)) => (u32::from(a) ^ u32::from(*b)) >> (32 - net.1 as u32).min(31) == 0 || net.1 == 0,
        (IpAddr::V6(a), IpAddr::V6(b)) => (u128::from(a) ^ u128::from(*b)) >> (128 - net.1 as u32).min(127) == 0,
        _ => false,
    }
}

pub fn set_trusted_proxies(rules: &[String]) -> Result<(), String> {
    let mut list: Vec<Net> = CLOUDFLARE.iter().filter_map(|r| parse_rule(r)).collect();
    for r in rules { list.push(parse_rule(r).ok_or_else(|| format!("Не адрес и не подсеть: {r}"))?); }
    *TRUSTED.write().unwrap() = list;
    Ok(())
}

/// Адрес без оболочки IPv4-в-IPv6 и квадратных скобок
pub fn parse_ip(s: &str) -> Option<IpAddr> {
    let s = s.trim_start_matches('[').trim_end_matches(']');
    s.parse::<IpAddr>().ok().map(unmap)
}
pub fn unmap(ip: IpAddr) -> IpAddr {
    match ip { IpAddr::V6(v) => v.to_ipv4_mapped().map(IpAddr::V4).unwrap_or(ip), v => v }
}

pub fn is_loopback(ip: &IpAddr) -> bool { ip.is_loopback() }

pub fn is_private(ip: &IpAddr) -> bool {
    match ip {
        IpAddr::V4(v) => v.is_private() || v.is_link_local(),
        IpAddr::V6(v) => { let s = v.segments()[0]; s & 0xfe00 == 0xfc00 || s & 0xffc0 == 0xfe80 }
    }
}

/// Куда серверу нельзя ходить никогда: метаданные облаков, 0.0.0.0, мультикаст
pub fn is_forbidden(ip: &IpAddr) -> bool {
    match ip {
        IpAddr::V4(v) => { let o = v.octets(); o[0] == 0 || o[0] >= 224 || (o[0] == 169 && o[1] == 254) }
        IpAddr::V6(v) => {
            let s = v.segments();
            v.is_unspecified() || s[0] & 0xffc0 == 0xfe80 || s[0] & 0xff00 == 0xff00 || (s[0] == 0x64 && s[1] == 0xff9b)
        }
    }
}

/// Внутренний адрес: сам сервер, домашняя сеть, CGNAT/Tailscale
pub fn is_internal(ip: &IpAddr) -> bool {
    if is_loopback(ip) || is_private(ip) { return true; }
    matches!(ip, IpAddr::V4(v) if v.octets()[0] == 100 && (64..=127).contains(&v.octets()[1]))
}

fn is_trusted_proxy(ip: &IpAddr) -> bool { is_loopback(ip) || TRUSTED.read().unwrap().iter().any(|n| contains(n, ip)) }

fn hop(s: &str) -> Option<IpAddr> {
    let s = s.trim();
    if let Some(rest) = s.strip_prefix('[') { return parse_ip(rest.split(']').next()?); }
    if let Some((a, port)) = s.rsplit_once(':') {
        if !a.contains(':') && port.chars().all(|c| c.is_ascii_digit()) { return parse_ip(a); }
    }
    parse_ip(s)
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Address {
    pub ip: Option<IpAddr>,
    pub proxied: bool,
}
impl Address {
    pub fn text(&self) -> String { self.ip.map(|i| i.to_string()).unwrap_or_else(|| "unknown".into()) }
    pub fn home(&self) -> bool { self.ip.is_some_and(|i| is_loopback(&i) || is_private(&i)) }
}

/// Заголовкам верим только от своего прокси и читаем справа налево; домашний
/// адрес за прокси при внешнем левее — это внешний запрос.
pub fn client_address(peer: IpAddr, xff: Option<&str>, real: Option<&str>) -> Address {
    let peer = unmap(peer);
    let list = xff.filter(|s| !s.is_empty()).or(real.filter(|s| !s.is_empty()));
    let Some(list) = list.filter(|_| is_trusted_proxy(&peer) || is_private(&peer)) else { return Address { ip: Some(peer), proxied: false } };
    let hops: Vec<Option<IpAddr>> = list.split(',').filter(|s| !s.trim().is_empty()).map(hop).collect();
    if hops.is_empty() { return Address { ip: None, proxied: true }; }
    let mut i = hops.len() - 1;
    while i > 0 && hops[i].is_some_and(|h| is_trusted_proxy(&h)) { i -= 1; }
    let mut ip = hops[i];
    if ip.is_some_and(|x| is_private(&x)) {
        if let Some(outer) = hops[..i].iter().rev().flatten().find(|h| !is_private(h) && !is_trusted_proxy(h)) { ip = Some(*outer); }
    }
    Address { ip, proxied: true }
}

#[cfg(test)]
mod tests {
    use super::*;
    fn at(peer: &str, xff: &str) -> (String, bool) {
        let a = client_address(peer.parse().unwrap(), Some(xff), None);
        (a.text(), a.proxied)
    }
    #[test]
    fn spoofed_headers() {
        assert_eq!(at("8.8.8.8", "192.168.1.5"), ("8.8.8.8".into(), false));
        assert_eq!(at("127.0.0.1", "192.168.1.5, 8.8.8.8"), ("8.8.8.8".into(), true));
        assert_eq!(at("127.0.0.1", "8.8.8.8, 192.168.1.5"), ("8.8.8.8".into(), true));
        assert_eq!(at("::1", "1.2.3.4, 162.158.1.1"), ("1.2.3.4".into(), true));
        assert_eq!(at("::ffff:127.0.0.1", "9.9.9.9:4431"), ("9.9.9.9".into(), true));
        assert_eq!(at("127.0.0.1", "мусор"), ("unknown".into(), true));
    }
    #[test]
    fn targets() {
        for x in ["169.254.169.254", "0.0.0.0", "224.0.0.1", "::", "fe80::1", "64:ff9b::a9fe:a9fe"] { assert!(is_forbidden(&parse_ip(x).unwrap()), "{x}"); }
        for x in ["127.0.0.1", "::1", "10.0.0.1", "192.168.0.1", "100.64.0.1", "fd00::1", "::ffff:10.0.0.1"] { assert!(is_internal(&parse_ip(x).unwrap()), "{x}"); }
        for x in ["8.8.8.8", "172.32.0.1", "100.128.0.1"] { assert!(!is_internal(&parse_ip(x).unwrap()), "{x}"); }
        assert!(set_trusted_proxies(&["опечатка".into()]).is_err());
        assert!(contains(&parse_rule("10.0.0.0/8").unwrap(), &"10.200.1.1".parse().unwrap()));
        assert!(!contains(&parse_rule("8.8.8.8").unwrap(), &"8.8.8.9".parse().unwrap()));
        assert!(!contains(&parse_rule("128.0.0.0/1").unwrap(), &"1.1.1.1".parse().unwrap()));
    }
}
