#!/usr/bin/env lua
local json = require("cjson")
-- 显式带上 /rhos/lib，与 vrctl-agent.service 一致，避免非 agent 环境找不到 libclish
CLISH_CMD="env PATH=/rhos/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin LD_LIBRARY_PATH=/rhos/lib /rhos/bin/clish --lock --log -x /rhos/etc/cli/enable-view -w configure-view"

function execute_command(cmd)
    local handle = io.popen(cmd)
    local result = handle:read("*a")
    handle:close()
    if result == "" then
        result = nil
    end
    return result
end
local meta = {
    __call = function(self, op, cur_table, new_table)
        if op == "add" then
            if cur_table ~= nil then
                self.add_interface_all(cur_table)   
            end        
        elseif op == "update" then
            self.update_interface_all(cur_table, new_table)
        elseif op == "del" then
            self.del_interface_all(cur_table)
        elseif op == "clear_all_acl" then
            self.clear_all_interface_acl(cur_table)
        end
    end
}

interfaces = {}

interfaces.list = { "interfaces_BondEthernet",
    "subinterfaces_BondEthernet",
    "interfaces_TapEthernet",
    "subinterfaces_TapEthernet",
    "interfaces_memif",
    "subinterfaces_memif",
    "interfaces_GigabitEthernet",
    "subinterfaces_GigabitEthernet",
    "interfaces_lo",
    "interfaces_Loopback",
    "interfaces_Tunnel",
    "subinterfaces_Tunnel" }

-- Normalize interface name for CLISH: "Loopback1" / "Loopback 1" -> "Loopback 1"
function interfaces.cli_if_name(interface_name)
    if interface_name == nil then
        return nil
    end
    local loop_num = string.match(interface_name, "^Loopback%s*([1-9][0-9]*)$")
    if loop_num then
        return string.format("Loopback %s", loop_num)
    end
    return interface_name
end


function interfaces.add_interface_all(cur_table)
    for _, v in pairs(interfaces.list) do
        if cur_table[v] then
            for _, v2 in pairs(cur_table[v]) do
                interfaces.add_interface_part(v2)
            end
        end
    end
end

function interfaces.del_interface_all(cur_table)
    for i= #interfaces.list, 1, -1 do
        if cur_table[interfaces.list[i]] then
            for _, v2 in pairs(cur_table[interfaces.list[i]]) do
                interfaces.del_interface_part(v2)
            end
        end
    end
end

function interfaces.update_interface_all(cur_table, new_table)
    for _, v in pairs(interfaces.list) do
        if new_table[v] and not cur_table[v] then
            for _, v2 in pairs(new_table[v]) do
                interfaces.add_interface_part(v2)
            end
        end
        if cur_table[v] and new_table[v] then
            -- add update interface
            for _, v2 in pairs(new_table[v]) do
                local found = false
                for _, v3 in pairs(cur_table[v]) do
                    if v2.name == v3.name then
                        found = true
                        interfaces.compare_interface_part(v3, v2)
                        break
                    end
                end
                if not found then
                    interfaces.add_interface_part(v2)
                end
            end
            -- del interface
            for _, v2 in pairs(cur_table[v]) do
                local found = false
                for _, v3 in pairs(new_table[v]) do
                    if v2.name == v3.name then
                        found = true
                        break
                    end
                end
                if not found then
                    interfaces.del_interface_part(v2)
                end
            end
        end
    end
    for i= #interfaces.list, 1, -1 do
        if cur_table[interfaces.list[i]] and not new_table[interfaces.list[i]] then
            for _, v2 in pairs(cur_table[interfaces.list[i]]) do
                interfaces.del_interface_part(v2)
            end
        end
    end
end

-- 将空串/空白视为未配置，便于按 VR2 意图清掉口上残留地址
function interfaces.normalize_addr(addr)
    if addr == nil then
        return nil
    end
    if type(addr) ~= "string" then
        return addr
    end
    local trimmed = addr:match("^%s*(.-)%s*$")
    if trimmed == nil or trimmed == "" then
        return nil
    end
    return trimmed
end

-- VR2 口名含空格（GigabitEthernet 0/7/0），tap-inject 左侧无空格
function interfaces.resolve_vswif(interface_name)
    if interface_name == nil then
        return nil
    end
    local key = string.gsub(interface_name, "%s+", "")
    local cmd = string.format(
        "vctl show tap-inject | awk -v n='%s' '{k=$1; gsub(/[ \\t]+/,\"\",k); if (k==n) { print $3; exit }}'",
        key
    )
    local out = execute_command(cmd)
    if not out then
        return nil
    end
    return out:match("^%s*(%S+)")
end

function interfaces.list_live_addrs(interface_name, family)
    local addrs = {}
    local vsw = interfaces.resolve_vswif(interface_name)
    if not vsw then
        return addrs
    end
    local cmd
    if family == "6" then
        cmd = string.format("ip -6 -o addr show dev '%s' scope global 2>/dev/null | awk '{print $4}'", vsw)
    else
        cmd = string.format("ip -4 -o addr show dev '%s' 2>/dev/null | awk '{print $4}'", vsw)
    end
    local out = execute_command(cmd)
    if not out then
        return addrs
    end
    for line in string.gmatch(out, "[^\r\n]+") do
        local a = line:match("^%s*(%S+)")
        if a then
            table.insert(addrs, a)
        end
    end
    return addrs
end

-- VRRP VIP 会出现在口的 live 地址里，同步 static 时不得当多余地址清掉
function interfaces.collect_vrrp_keep_addrs(vrrp)
    local keep = {}
    if not vrrp then
        return keep
    end
    for _, item in pairs(vrrp) do
        local list = item and item.virtual_ipaddress
        if type(list) == "table" then
            for _, raw in pairs(list) do
                if type(raw) == "string" then
                    for token in string.gmatch(raw, "%S+") do
                        keep[token] = true
                    end
                end
            end
        end
    end
    return keep
end

-- 合并 keep 集合（撕 VRRP 时 new 为空，仍须暂留 cur 的 VIP）
function interfaces.merge_keep_addrs(a, b)
    local keep = {}
    if a then
        for addr, _ in pairs(a) do
            keep[addr] = true
        end
    end
    if b then
        for addr, _ in pairs(b) do
            keep[addr] = true
        end
    end
    return keep
end

-- 以 VR2 意图为准：清掉口上多余地址，再写入期望地址（含期望为空时全清）
function interfaces.sync_interface_v4addr(interface_name, desired, keep)
    desired = interfaces.normalize_addr(desired)
    keep = keep or {}
    local live = interfaces.list_live_addrs(interface_name, "4")
    local has_desired = false
    for _, addr in ipairs(live) do
        if desired ~= nil and addr == desired then
            has_desired = true
        elseif not keep[addr] then
            interfaces.del_interface_v4addr(interface_name, addr)
        end
    end
    if desired and not has_desired then
        interfaces.add_interface_v4addr(interface_name, desired)
    end
end

function interfaces.sync_interface_v6addr(interface_name, desired, keep)
    desired = interfaces.normalize_addr(desired)
    keep = keep or {}
    local live = interfaces.list_live_addrs(interface_name, "6")
    local has_desired = false
    for _, addr in ipairs(live) do
        if desired ~= nil and addr == desired then
            has_desired = true
        elseif not keep[addr] then
            interfaces.del_interface_v6addr(interface_name, addr)
        end
    end
    if desired and not has_desired then
        interfaces.add_interface_v6addr(interface_name, desired)
    end
end

-- 新配置要求 up 时，先 no shutdown 再写地址。konf 里已有该行也要发，
-- 由 clish 动作把已存在的 no shutdown 重新落到 vsw/VPP。
function interfaces.ensure_up_before_addr(interface_name, status)
    if status == "up" and interface_name and not interfaces.is_legacy_loopback(interface_name) then
        interfaces.set_interface_status(interface_name, "up")
    end
end

function interfaces.add_interface_part(interface_table)
    if interface_table == nil then
        return
    end
    -- Loopback0 is retained only for config replay compatibility.  Do not
    -- apply new Agent-managed configuration to its hidden CLI entry.
    if interface_table.name and string.match(interface_table.name, "^Loopback%s*0$") then
        print(string.format("Skip hidden legacy interface configuration: %s", interface_table.name))
        return
    end
    if interface_table.name then
        interfaces.add_interface(interface_table.name)
    end
    if interface_table.vlan then
        interfaces.add_interface_vlan(interface_table.name, interface_table.vlan)
    end
    interfaces.sync_interface_vrf(interface_table.name, interface_table.vrf, nil)
    interfaces.ensure_up_before_addr(interface_table.name, interface_table.status)
    -- 无论 VR2 是否带地址字段，都按意图同步，避免本地初始化残留 IPv4/IPv6
    local keep = interfaces.collect_vrrp_keep_addrs(interface_table.vrrp)
    interfaces.sync_interface_v4addr(interface_table.name, interface_table.ipv4_static, keep)
    interfaces.sync_interface_v6addr(interface_table.name, interface_table.ipv6_static, keep)
    interfaces.sync_interface_nd_proxy(interface_table.name, nil, interface_table.ipv6_nd_proxy)
    if interface_table.vrrp then
        for _, v in pairs(interface_table.vrrp) do
            interfaces.add_interface_vrrp_part(interface_table.name, v)
        end
    end
    if interface_table.acl then
        for _, v in pairs(interface_table.acl) do
            interfaces.add_interface_acl(interface_table.name, v)
        end
    end
    -- lo reaches this point (only Loopback0 returns early above).  Its admin status
    -- is never Agent-managed: a shutdown on lo would tear down every local socket
    -- on the box, including konfd and FRR.
    if interface_table.status and interface_table.status ~= "up" and not interfaces.is_legacy_loopback(interface_table.name) then
        interfaces.set_interface_status(interface_table.name, interface_table.status)
    end
end

function interfaces.del_interface_part(interface_table)
    if interface_table == nil then
        return
    end
    -- Legacy lo/Loopback0: clear addresses only.  The interface itself must not be
    -- deleted, and its admin status must not be touched: shutting down lo would
    -- tear down every local socket on the box, including konfd and FRR.
    if interfaces.is_legacy_loopback(interface_table.name) then
        if interface_table.ipv4_static then
            interfaces.del_interface_v4addr(interface_table.name, interface_table.ipv4_static)
        end
        if interface_table.ipv6_static then
            interfaces.del_interface_v6addr(interface_table.name, interface_table.ipv6_static)
        end
        return
    end
   if string.find(interface_table.name, "GigabitEthernet") and not string.find(interface_table.name, "%.") then
        interfaces.set_interface_status(interface_table.name, "down")
        if interface_table.vrrp then
            for _, v in pairs(interface_table.vrrp) do
                interfaces.del_interface_vrrp_part(interface_table.name, v)
            end
        end
        if interface_table.ipv6_nd_proxy then
            interfaces.del_interface_nd_proxy(interface_table.name, interface_table.ipv6_nd_proxy)
        end
        if interface_table.ipv4_static then
            interfaces.del_interface_v4addr(interface_table.name, interface_table.ipv4_static)
        end
        if interface_table.ipv6_static then
            interfaces.del_interface_v6addr(interface_table.name, interface_table.ipv6_static)
        end
        local live_vrf, live_enabled, cmd_ok = interfaces.get_live_interface_vrf(interface_table.name)
        if interface_table.vrf or (cmd_ok and (live_vrf ~= nil or live_enabled)) then
            interfaces.del_interface_vrf(interface_table.name)
        end
        if interface_table.acl then
            for _, v in pairs(interface_table.acl) do
                interfaces.del_interface_acl(interface_table.name, v)
            end
        end
        if string.find(interface_table.name, "%.") then
            interfaces.del_interface(interface_table.name)
        end
    else
        interfaces.del_interface(interface_table.name)
    end
end
function interfaces.compare_interface_part(cur_table, new_table)
    if not cur_table then
        return 
    end
    if not new_table then
        return 
    end
    if cur_table.name ~= new_table.name then
        return
    end
    if cur_table.vlan ~= new_table.vlan then
        interfaces.del_interface_vlan(cur_table.name, cur_table.vlan)
        interfaces.add_interface_vlan(cur_table.name, new_table.vlan)
    end
    local vrf_changed = interfaces.sync_interface_vrf(cur_table.name, new_table.vrf, cur_table.vrf)
    if vrf_changed then
        -- 实态 VRF 变更（含清残留/补丢失）后重刷接口地址、ND proxy、VRRP、ACL 与状态
        interfaces.ensure_up_before_addr(cur_table.name, new_table.status)
        local keep = interfaces.merge_keep_addrs(
            interfaces.collect_vrrp_keep_addrs(cur_table.vrrp),
            interfaces.collect_vrrp_keep_addrs(new_table.vrrp)
        )
        interfaces.sync_interface_v4addr(cur_table.name, new_table.ipv4_static, keep)
        interfaces.sync_interface_v6addr(cur_table.name, new_table.ipv6_static, keep)
        interfaces.sync_interface_nd_proxy(cur_table.name, nil, new_table.ipv6_nd_proxy)
        if new_table.vrrp then
            for _, v in pairs(new_table.vrrp) do
                interfaces.add_interface_vrrp_part(cur_table.name, v)
            end
        end
        if new_table.acl then
            for _, v in pairs(new_table.acl) do
                interfaces.add_interface_acl(cur_table.name, v)
            end
        end
        if new_table.status ~= "up" then
            interfaces.set_interface_status(cur_table.name, new_table.status)
        end
    else
        -- 始终按 new（VR2 意图）同步地址，不依赖 bak 是否记录过本地残留地址。
        -- 解散 HA / 撕 VRRP 时 new.vrrp 为空，但 MASTER 上 VIP 仍在 live：
        -- 若用 no ip address 清 VIP，konfd 会连带丢掉同口 primary（VPP 仍保留）。
        -- 故 keep 须含 cur 的 VIP，交给后续 compare_interface_vrrp_part 用
        -- no vrrp vrid … virtual_ipaddress 正规拆除。
        interfaces.ensure_up_before_addr(new_table.name, new_table.status)
        local keep = interfaces.merge_keep_addrs(
            interfaces.collect_vrrp_keep_addrs(cur_table.vrrp),
            interfaces.collect_vrrp_keep_addrs(new_table.vrrp)
        )
        interfaces.sync_interface_v4addr(cur_table.name, new_table.ipv4_static, keep)
        interfaces.sync_interface_v6addr(cur_table.name, new_table.ipv6_static, keep)
        interfaces.sync_interface_nd_proxy(cur_table.name, cur_table.ipv6_nd_proxy, new_table.ipv6_nd_proxy)
        interfaces.compare_interface_vrrp_part(cur_table.name, cur_table.vrrp, new_table.vrrp)
        interfaces.compare_interface_acl_part(cur_table.name, cur_table.acl, new_table.acl)
        if new_table.status ~= "up" and cur_table.status ~= new_table.status then
            interfaces.set_interface_status(cur_table.name, new_table.status)
        end
    end
end


function interfaces.add_interface(interface_name)
    if interface_name == nil then
        return
    end
    -- Loopback0 config entry is hidden; do not create/enter via Agent.
    if string.match(interface_name, "^Loopback%s*0$") then
        print(string.format("Skip creating hidden legacy interface: %s (use Loopback N, N>=1)", interface_name))
        return
    end
    local cli_name = interfaces.cli_if_name(interface_name)
    local cmd = string.format("%s -c 'interface %s'", CLISH_CMD, cli_name)
    print(cmd)
    local result = execute_command(cmd)
    return result
end

function interfaces.is_legacy_loopback(interface_name)
    if interface_name == nil then
        return false
    end
    if interface_name == "lo" then
        return true
    end
    return string.match(interface_name, "^Loopback%s*0$") ~= nil
end

function interfaces.del_interface(interface_name)
    if interface_name == nil then
        return
    end
    -- Legacy lo/Loopback0 are system interfaces and cannot be deleted via CLI.
    if interfaces.is_legacy_loopback(interface_name) then
        print(string.format("Skip deleting legacy loopback interface: %s", interface_name))
        return
    end
    local cli_name = interfaces.cli_if_name(interface_name)
    local cmd = string.format("%s -c 'no interface %s'", CLISH_CMD, cli_name)
    print(cmd)
    local result = execute_command(cmd)
    return result
end

function interfaces.add_interface_vlan(interface_name, vlan_id)
    if interface_name == nil or vlan_id == nil then
        return
    end
    local cmd = string.format("%s -c 'interface %s' -c 'dot1q %i'", CLISH_CMD, interface_name, vlan_id)
    print(cmd)
    local result = execute_command(cmd)
    return result
end

function interfaces.del_interface_vlan(interface_name, vlan_id)
    if interface_name == nil or vlan_id == nil then
        return
    end
    local cmd = string.format("%s -c 'interface %s' -c 'no dot1q %i'", CLISH_CMD, interface_name, vlan_id)
    print(cmd)
    local result = execute_command(cmd)
    return result
end

function interfaces.normalize_vrf(vrf)
    if vrf == nil then
        return nil
    end
    if type(vrf) == "number" then
        if vrf == 0 then
            return nil
        end
        return math.floor(vrf)
    end
    if type(vrf) == "string" then
        local trimmed = vrf:match("^%s*(.-)%s*$")
        if trimmed == nil or trimmed == "" then
            return nil
        end
        local lower = string.lower(trimmed)
        if lower == "0" or lower == "default" then
            return nil
        end
        local num = tonumber(trimmed)
        if num ~= nil and string.match(trimmed, "^%d+$") then
            if num == 0 then
                return nil
            end
            return math.floor(num)
        end
        return trimmed
    end
    return vrf
end

function interfaces.normalize_if_key(interface_name)
    if interface_name == nil then
        return nil
    end
    local cli_name = interfaces.cli_if_name(interface_name)
    return string.lower(string.gsub(cli_name, "%s+", ""))
end

function interfaces.parse_running_interface_vrf(running_text, interface_name)
    if type(running_text) ~= "string" or interface_name == nil then
        return nil, false, false
    end
    local target_key = interfaces.normalize_if_key(interface_name)
    if not target_key then
        return nil, false, false
    end
    local in_target = false
    local found_iface = false
    local live_vrf = nil
    local live_enabled = false
    for line in string.gmatch(running_text, "[^\r\n]+") do
        local is_indented = string.match(line, "^%s") ~= nil
        local trimmed = line:match("^%s*(.-)%s*$")
        local lower = string.lower(trimmed)
        if trimmed == "!" then
            if in_target then
                break
            end
        elseif not is_indented then
            if in_target then
                break
            end
            if string.sub(lower, 1, 10) == "interface " or string.sub(lower, 1, 10) == "interface\t" then
                local hdr_name = string.sub(trimmed, 11)
                if interfaces.normalize_if_key(hdr_name) == target_key then
                    in_target = true
                    found_iface = true
                end
            end
        elseif in_target then
            if string.match(lower, "^vrf%s+enable$") then
                live_enabled = true
            else
                local vrf_val = string.match(trimmed, "^[Vv][Rr][Ff]%s+(%S+)$")
                if vrf_val then
                    live_vrf = interfaces.normalize_vrf(vrf_val)
                end
            end
        end
    end
    return live_vrf, live_enabled, found_iface
end

function interfaces.get_live_interface_vrf(interface_name)
    if interface_name == nil then
        return nil, false, false
    end
    local cmd = string.format("%s -c 'do show running-config' 2>/dev/null", CLISH_CMD)
    local out = execute_command(cmd)
    if not out or out == "" then
        return nil, false, false
    end
    local lower_out = string.lower(out)
    if not string.find(out, "!", 1, true) and not string.find(lower_out, "interface ", 1, true) then
        return nil, false, false
    end
    local live_vrf, live_enabled = interfaces.parse_running_interface_vrf(out, interface_name)
    return live_vrf, live_enabled, true
end

function interfaces.sync_interface_vrf(interface_name, desired_vrf, expected_cur_vrf)
    if interface_name == nil or interfaces.is_legacy_loopback(interface_name) then
        return false
    end
    local desired = interfaces.normalize_vrf(desired_vrf)
    local expected = interfaces.normalize_vrf(expected_cur_vrf)
    local live_vrf, live_enabled, cmd_ok = interfaces.get_live_interface_vrf(interface_name)
    if cmd_ok then
        if desired == nil then
            if live_vrf ~= nil or live_enabled then
                interfaces.del_interface_vrf(interface_name)
                return true
            end
            return false
        end
        if live_vrf == desired then
            if not live_enabled then
                interfaces.set_interface_vrf_status(interface_name, "enable")
                return true
            end
            return false
        end
        if live_vrf ~= nil then
            interfaces.del_interface_vrf(interface_name)
        else
            -- 实态缺失 VRF 时先清 default VRF 下残留地址，避免切入目标 VRF 后带脏地址
            interfaces.sync_interface_v4addr(interface_name, nil, {})
            interfaces.sync_interface_v6addr(interface_name, nil, {})
        end
        interfaces.add_interface_vrf(interface_name, desired)
        interfaces.set_interface_vrf_status(interface_name, "enable")
        return true
    end
    -- 读取实态失败时回退到 expected vs desired 比较，避免误删或漏配
    if expected ~= desired then
        if expected ~= nil then
            interfaces.del_interface_vrf(interface_name)
        end
        if desired ~= nil then
            interfaces.add_interface_vrf(interface_name, desired)
            interfaces.set_interface_vrf_status(interface_name, "enable")
        end
        return true
    end
    return false
end

function interfaces.add_interface_vrf(interface_name, vrf_name)
    local vrf_val = interfaces.normalize_vrf(vrf_name)
    if interface_name == nil or vrf_val == nil then
        return
    end
    local cli_name = interfaces.cli_if_name(interface_name)
    local cmd = string.format("%s -c 'interface %s' -c 'vrf %s'", CLISH_CMD, cli_name, tostring(vrf_val))
    print(cmd)
    local result = execute_command(cmd)
    return result
end

function interfaces.del_interface_vrf(interface_name)
    if interface_name == nil then
        return
    end
    local cli_name = interfaces.cli_if_name(interface_name)
    local cmd = string.format("%s -c 'interface %s' -c 'no vrf'", CLISH_CMD, cli_name)
    print(cmd)
    local result = execute_command(cmd)
    return result
end

function interfaces.set_interface_vrf_status(interface_name, status)
    if interface_name == nil or status == nil then
        return
    end
    local cli_name = interfaces.cli_if_name(interface_name)
    local cmd = ""
    if status == "enable" then
        cmd = string.format("%s -c 'interface %s' -c 'vrf enable'", CLISH_CMD, cli_name)
    else
        cmd = string.format("%s -c 'interface %s' -c 'no vrf enable'", CLISH_CMD, cli_name)
    end
    print(cmd)
    local result = execute_command(cmd)
    return result
end

function interfaces.add_interface_v4addr(interface_name, v4_addr)
    if interface_name == nil or v4_addr == nil then
        return
    end
    local cli_name = interfaces.cli_if_name(interface_name)
    local cmd = string.format("%s -c 'interface %s' -c 'ip address %s'", CLISH_CMD, cli_name, v4_addr)
    print(cmd)
    local result = execute_command(cmd)
    return result
end

function interfaces.del_interface_v4addr(interface_name, v4_addr)
    if interface_name == nil or v4_addr == nil then
        return
    end
    local cli_name = interfaces.cli_if_name(interface_name)
    local cmd = string.format("%s -c 'interface %s' -c 'no ip address %s'", CLISH_CMD, cli_name, v4_addr)
    print(cmd)
    local result = execute_command(cmd)
    return result
end

function interfaces.add_interface_v6addr(interface_name, v6_addr)
    if interface_name == nil or v6_addr == nil then
        return
    end
    local cli_name = interfaces.cli_if_name(interface_name)
    local cmd = string.format("%s -c 'interface %s' -c 'ipv6 address %s'", CLISH_CMD, cli_name, v6_addr)
    print(cmd)
    local result = execute_command(cmd)
    return result
end

function interfaces.del_interface_v6addr(interface_name, v6_addr)
    if interface_name == nil or v6_addr == nil then
        return
    end
    local cli_name = interfaces.cli_if_name(interface_name)
    local cmd = string.format("%s -c 'interface %s' -c 'no ipv6 address %s'", CLISH_CMD, cli_name, v6_addr)
    print(cmd)
    local result = execute_command(cmd)
    return result
end

function interfaces.normalize_nd_proxy(addr)
    if type(addr) ~= "string" then
        return nil
    end
    local trimmed = addr:match("^%s*(.-)%s*$")
    if trimmed == nil or trimmed == "" then
        return nil
    end
    return trimmed
end

function interfaces.add_interface_nd_proxy(interface_name, proxy_ip)
    proxy_ip = interfaces.normalize_nd_proxy(proxy_ip)
    if interface_name == nil or proxy_ip == nil then
        return
    end
    if interface_name == "lo" or string.match(interface_name, "^Loopback") then
        print(string.format("Skip IPv6 ND proxy on loopback: %s", interface_name))
        return
    end
    local cli_name = interfaces.cli_if_name(interface_name)
    local cmd = string.format("%s -c 'interface %s' -c 'ipv6 nd proxy %s'", CLISH_CMD, cli_name, proxy_ip)
    print(cmd)
    local result = execute_command(cmd)
    return result
end

function interfaces.del_interface_nd_proxy(interface_name, proxy_ip)
    proxy_ip = interfaces.normalize_nd_proxy(proxy_ip)
    if interface_name == nil or proxy_ip == nil then
        return
    end
    local cli_name = interfaces.cli_if_name(interface_name)
    local cmd = string.format("%s -c 'interface %s' -c 'no ipv6 nd proxy %s'", CLISH_CMD, cli_name, proxy_ip)
    print(cmd)
    local result = execute_command(cmd)
    return result
end

function interfaces.sync_interface_nd_proxy(interface_name, current, desired)
    current = interfaces.normalize_nd_proxy(current)
    desired = interfaces.normalize_nd_proxy(desired)
    if current == desired then
        return
    end
    if current then
        interfaces.del_interface_nd_proxy(interface_name, current)
    end
    if desired then
        interfaces.add_interface_nd_proxy(interface_name, desired)
    end
end

function interfaces.set_interface_status(interface_name, status)
    if interface_name == nil or status == nil then
        return
    end
    if status == "down" then
        status = "shutdown"
    else
        status = "no shutdown"
    end
    local cli_name = interfaces.cli_if_name(interface_name)
    local cmd = string.format("%s -c 'interface %s' -c '%s'", CLISH_CMD, cli_name, status)
    print(cmd)
    local result = execute_command(cmd)
    return result
end

-- ACL配置相关函数
function interfaces.add_interface_acl(interface_name, acl_config)
    if not interface_name or not acl_config or not acl_config.acl_id or not acl_config.direction then
        return
    end
    local cmd = string.format("%s -c 'interface %s' -c 'acl %d %s'", CLISH_CMD, interface_name, acl_config.acl_id, acl_config.direction)
    print(cmd)
    local result = execute_command(cmd)
    return result
end

function interfaces.del_interface_acl(interface_name, acl_config)
    if not interface_name or not acl_config or not acl_config.acl_id or not acl_config.direction then
        return
    end
    local cmd = string.format("%s -c 'interface %s' -c 'no acl %d %s'", CLISH_CMD, interface_name, acl_config.acl_id, acl_config.direction)
    print(cmd)
    local result = execute_command(cmd)
    return result
end

-- 移除接口上所有ACL配置
function interfaces.clear_interface_acl(interface_name, acl_list)
    if not interface_name then
        return
    end
    
    if acl_list then
        -- 根据具体的ACL ID和方向移除ACL
        for _, acl in pairs(acl_list) do
            if acl.acl_id and acl.direction then
                local cmd = string.format("%s -c 'interface %s' -c 'no acl %d %s'", CLISH_CMD, interface_name, acl.acl_id, acl.direction)
                print(cmd)
                execute_command(cmd)
            end
        end
    end
end

-- 移除所有接口上的所有ACL配置
function interfaces.clear_all_interface_acl(cur_table)
    if not cur_table then
        return
    end
    
    for _, v in pairs(interfaces.list) do
        if cur_table[v] then
            for _, v2 in pairs(cur_table[v]) do
                if v2.name and v2.acl then
                    interfaces.clear_interface_acl(v2.name, v2.acl)
                end
            end
        end
    end
end

function interfaces.compare_interface_acl_part(interface_name, cur_table, new_table)
    if not interface_name then
        return
    end
    
    -- 只有新表，添加所有ACL配置
    if not cur_table and new_table then
        for _, v in pairs(new_table) do
            interfaces.add_interface_acl(interface_name, v)
        end
        return
    end
    
    -- 只有旧表，删除所有ACL配置
    if cur_table and not new_table then
        for _, v in pairs(cur_table) do
            interfaces.del_interface_acl(interface_name, v)
        end
        return
    end
    
    -- 新旧表都存在，比较并更新
    if cur_table and new_table then
        -- 1. 删除不再需要的ACL配置
        for _, cur_acl in pairs(cur_table) do
            local found = false
            for _, new_acl in pairs(new_table) do
                if cur_acl.acl_id == new_acl.acl_id and cur_acl.direction == new_acl.direction then
                    found = true
                    break
                end
            end
            if not found then
                interfaces.del_interface_acl(interface_name, cur_acl)
            end
        end
        
        -- 2. 添加新的或更新的ACL配置
        for _, new_acl in pairs(new_table) do
            local found = false
            for _, cur_acl in pairs(cur_table) do
                if cur_acl.acl_id == new_acl.acl_id and cur_acl.direction == new_acl.direction then
                    found = true
                    -- 先删除旧的ACL配置
                    interfaces.del_interface_acl(interface_name, cur_acl)
                    break
                end
            end
            -- 添加新的ACL配置
            interfaces.add_interface_acl(interface_name, new_acl)
        end
    end
end

--[[
"vrrp":[
        {
            "vrid":1, #取值范围[1,232]
            "advert_interval":30, #取值范围[1,256]
            "preempt":true, #默认抢占；false 时下发 vrrp vrid N disable-preempt
            "auth_pass":"1235456",  #string
            "priority":200,#取值范围[1,255],越大优先级越高
            "unicast_peer":"10.16.160.125",  # HA 单播对端
            "unicast_source":"10.16.160.124",  # HA 单播本端源
            "virtual_ipaddress":[
                "12.12.12.1/16",
                "1.1.1.1/16 1.1.1.16/16"
            ]
        }
    ],
]]
function interfaces.add_interface_vrrp_part(interface_name, cur_table)
    if not cur_table then
        return
    end
    if not cur_table.vrid then
        return
    end
    if cur_table.advert_interval then
        interfaces.add_interface_vrrp_advert_interval(interface_name, cur_table.vrid, cur_table.advert_interval)
    end
    if cur_table.auth_pass then
        interfaces.add_interface_vrrp_auth_pass(interface_name, cur_table.vrid, cur_table.auth_pass)
    end
    if cur_table.priority then
        interfaces.add_interface_vrrp_priority(interface_name, cur_table.vrid, cur_table.priority)
    end
    -- 现网 HA 单播宣告：vrrp vrid N unicast-peer / unicast-source
    if cur_table.unicast_peer then
        interfaces.add_interface_vrrp_unicast_peer(interface_name, cur_table.vrid, cur_table.unicast_peer)
    end
    if cur_table.unicast_source then
        interfaces.add_interface_vrrp_unicast_source(interface_name, cur_table.vrid, cur_table.unicast_source)
    end
    if cur_table.virtual_ipaddress then
        for _, v in pairs(cur_table.virtual_ipaddress) do
            interfaces.add_interface_vrrp_virtual_ipaddress(interface_name, cur_table.vrid, v)
        end
    end
    -- 抢占须在实例已创建后下发；字段缺省=设备默认抢占，不写 CLI
    if cur_table.preempt == false or cur_table.preempt == true then
        interfaces.apply_interface_vrrp_preempt(interface_name, cur_table.vrid, cur_table.preempt)
    end
end

function interfaces.del_interface_vrrp_part(interface_name, cur_table)
    if not cur_table then
        return
    end
    if not cur_table.vrid then
        return
    end
    if cur_table.advert_interval then
        interfaces.del_interface_vrrp_advert_interval(interface_name, cur_table.vrid, cur_table.advert_interval)
    end
    if cur_table.auth_pass then
        interfaces.del_interface_vrrp_auth_pass(interface_name, cur_table.vrid, cur_table.auth_pass)
    end
    if cur_table.priority then
        interfaces.del_interface_vrrp_priority(interface_name, cur_table.vrid, cur_table.priority)
    end
    if cur_table.unicast_peer then
        interfaces.del_interface_vrrp_unicast_peer(interface_name, cur_table.vrid, cur_table.unicast_peer)
    end
    if cur_table.unicast_source then
        interfaces.del_interface_vrrp_unicast_source(interface_name, cur_table.vrid, cur_table.unicast_source)
    end
    if cur_table.virtual_ipaddress then
        for _, v in pairs(cur_table.virtual_ipaddress) do
            interfaces.del_interface_vrrp_virtual_ipaddress(interface_name, cur_table.vrid, v)
        end
    end
    -- 删实例时无条件清 disable-preempt，避免旧 JSON 无 preempt=false 时残留
    interfaces.del_interface_vrrp_disable_preempt(interface_name, cur_table.vrid)
end

function interfaces.compare_interface_vrrp_part(interface_name, cur_table, new_table)
    if not interface_name then
        return
    end
    if not cur_table and new_table then
        for _, v in pairs(new_table) do
            interfaces.add_interface_vrrp_part(interface_name, v)
        end
    end
    if cur_table and not new_table then
        for _, v in pairs(cur_table) do
            interfaces.del_interface_vrrp_part(interface_name, v)
        end
    end
    -- 更新vrrp
    if cur_table and new_table then
        -- 增加更新vrrp内部配置
        for _, v in pairs(new_table) do
            local found = false
            for _, v2 in pairs(cur_table) do
                if v.vrid == v2.vrid then
                    found = true
                    if v.advert_interval ~= v2.advert_interval then
                        interfaces.del_interface_vrrp_advert_interval(interface_name, v.vrid, v2.advert_interval)
                        interfaces.add_interface_vrrp_advert_interval(interface_name, v.vrid, v.advert_interval)
                    end
                    if v.auth_pass ~= v2.auth_pass then
                        interfaces.del_interface_vrrp_auth_pass(interface_name, v.vrid, v2.auth_pass)
                        interfaces.add_interface_vrrp_auth_pass(interface_name, v.vrid, v.auth_pass)
                    end
                    if v.priority ~= v2.priority then
                        interfaces.del_interface_vrrp_priority(interface_name, v.vrid, v2.priority)
                        interfaces.add_interface_vrrp_priority(interface_name, v.vrid, v.priority)
                    end
                    if v.unicast_peer ~= v2.unicast_peer then
                        if v2.unicast_peer then
                            interfaces.del_interface_vrrp_unicast_peer(interface_name, v.vrid, v2.unicast_peer)
                        end
                        if v.unicast_peer then
                            interfaces.add_interface_vrrp_unicast_peer(interface_name, v.vrid, v.unicast_peer)
                        end
                    end
                    if v.unicast_source ~= v2.unicast_source then
                        if v2.unicast_source then
                            interfaces.del_interface_vrrp_unicast_source(interface_name, v.vrid, v2.unicast_source)
                        end
                        if v.unicast_source then
                            interfaces.add_interface_vrrp_unicast_source(interface_name, v.vrid, v.unicast_source)
                        end
                    end
                    -- 新侧显式 boolean 时一律 apply，避免旧 JSON 缺 preempt(nil) 与 true 同态导致 sticky disable-preempt
                    if v.preempt == false or v.preempt == true then
                        if v.preempt ~= v2.preempt then
                            interfaces.apply_interface_vrrp_preempt(interface_name, v.vrid, v.preempt)
                        end
                    end
                    interfaces.compare_interface_vrrp_virtual_ipaddress(interface_name, v.vrid, v2.virtual_ipaddress, v.virtual_ipaddress)
                    break
                end
            end
            if not found then
                interfaces.add_interface_vrrp_part(interface_name, v)
            end
        end
        -- 删除vrrp内部配置
        for _, v in pairs(cur_table) do
            local found = false
            for _, v2 in pairs(new_table) do
                if v.vrid == v2.vrid then
                    found = true
                    break
                end
            end
            if not found then
                interfaces.del_interface_vrrp_part(interface_name, v)
            end
        end
    end
end

function interfaces.compare_interface_vrrp_virtual_ipaddress(interface_name, vrid, cur_table, new_table)
    if not interface_name then
        return
    end
    if not cur_table and new_table then
        for _, v in pairs(new_table) do
            interfaces.add_interface_vrrp_virtual_ipaddress(interface_name, vrid, v)
        end
    end
    if cur_table and not new_table then
        for _, v in pairs(cur_table) do
            interfaces.del_interface_vrrp_virtual_ipaddress(interface_name, vrid, v)
        end
    end
    if cur_table and new_table then
        --删除虚拟ip
        for _, v in pairs(cur_table) do
            local found = false
            for _, v2 in pairs(new_table) do
                if v == v2 then
                    found = true
                    break
                end
            end
            if not found then
                interfaces.del_interface_vrrp_virtual_ipaddress(interface_name, vrid, v)
            end
        end
        -- 增加虚拟ip
        for _, v in pairs(new_table) do
            local found = false
            for _, v2 in pairs(cur_table) do
                if v == v2 then
                    found = true
                    break
                end
            end
            if not found then
                interfaces.add_interface_vrrp_virtual_ipaddress(interface_name, vrid, v)
            end
        end
    end
end

function interfaces.add_interface_vrrp_advert_interval(interface_name, vrid, advert_interval)
    if interface_name == nil or vrid == nil or advert_interval == nil then
        return
    end
    local cmd = string.format("%s -c 'interface %s' -c 'vrrp vrid %i advert_int %i'", CLISH_CMD, interface_name, vrid, advert_interval)
    print(cmd)
    local result = execute_command(cmd)
    return result
end

function interfaces.del_interface_vrrp_advert_interval(interface_name, vrid, advert_interval)
    if interface_name == nil or vrid == nil or advert_interval == nil then
        return
    end
    local cmd = string.format("%s -c 'interface %s' -c 'no vrrp vrid %i advert_int %i'", CLISH_CMD, interface_name, vrid, advert_interval)
    print(cmd)
    local result = execute_command(cmd)
    return result
end

-- 设备 CLI：vrrp vrid N disable-preempt / no vrrp vrid N disable-preempt（默认抢占）
function interfaces.apply_interface_vrrp_preempt(interface_name, vrid, preempt)
    if preempt == false then
        return interfaces.add_interface_vrrp_disable_preempt(interface_name, vrid)
    end
    return interfaces.del_interface_vrrp_disable_preempt(interface_name, vrid)
end

function interfaces.add_interface_vrrp_disable_preempt(interface_name, vrid)
    if interface_name == nil or vrid == nil then
        return
    end
    local cmd = string.format("%s -c 'interface %s' -c 'vrrp vrid %i disable-preempt'", CLISH_CMD, interface_name, vrid)
    print(cmd)
    local result = execute_command(cmd)
    return result
end

function interfaces.del_interface_vrrp_disable_preempt(interface_name, vrid)
    if interface_name == nil or vrid == nil then
        return
    end
    local cmd = string.format("%s -c 'interface %s' -c 'no vrrp vrid %i disable-preempt'", CLISH_CMD, interface_name, vrid)
    print(cmd)
    local result = execute_command(cmd)
    return result
end

function interfaces.add_interface_vrrp_auth_pass(interface_name, vrid, auth_pass)
    if interface_name == nil or vrid == nil or auth_pass == nil then
        return
    end
    local cmd = string.format("%s -c 'interface %s' -c 'vrrp vrid %i auth_pass %s'", CLISH_CMD, interface_name, vrid, auth_pass)
    print(cmd)
    local result = execute_command(cmd)
    return result
end

function interfaces.del_interface_vrrp_auth_pass(interface_name, vrid, auth_pass)
    if interface_name == nil or vrid == nil or auth_pass == nil then
        return
    end
    local cmd = string.format("%s -c 'interface %s' -c 'no vrrp vrid %i auth_pass %s'", CLISH_CMD, interface_name, vrid, auth_pass)
    print(cmd)
    local result = execute_command(cmd)
    return result
end

function interfaces.add_interface_vrrp_priority(interface_name, vrid, priority)
    if interface_name == nil or vrid == nil or priority == nil then
        return
    end
    local cmd = string.format("%s -c 'interface %s' -c 'vrrp vrid %i priority %i'", CLISH_CMD, interface_name, vrid, priority)
    print(cmd)
    local result = execute_command(cmd)
    return result
end

function interfaces.del_interface_vrrp_priority(interface_name, vrid, priority)
    if interface_name == nil or vrid == nil or priority == nil then
        return
    end
    local cmd = string.format("%s -c 'interface %s' -c 'no vrrp vrid %i priority %i'", CLISH_CMD, interface_name, vrid, priority)
    print(cmd)
    local result = execute_command(cmd)
    return result
end

function interfaces.add_interface_vrrp_unicast_peer(interface_name, vrid, unicast_peer)
    if interface_name == nil or vrid == nil or unicast_peer == nil then
        return
    end
    local cmd = string.format("%s -c 'interface %s' -c 'vrrp vrid %i unicast-peer %s'", CLISH_CMD, interface_name, vrid, unicast_peer)
    local result = execute_command(cmd)
    print(cmd)
    return result
end

function interfaces.del_interface_vrrp_unicast_peer(interface_name, vrid, unicast_peer)
    if interface_name == nil or vrid == nil or unicast_peer == nil then
        return
    end
    local cmd = string.format("%s -c 'interface %s' -c 'no vrrp vrid %i unicast-peer %s'", CLISH_CMD, interface_name, vrid, unicast_peer)
    local result = execute_command(cmd)
    print(cmd)
    return result
end

function interfaces.add_interface_vrrp_unicast_source(interface_name, vrid, unicast_source)
    if interface_name == nil or vrid == nil or unicast_source == nil then
        return
    end
    local cmd = string.format("%s -c 'interface %s' -c 'vrrp vrid %i unicast-source %s'", CLISH_CMD, interface_name, vrid, unicast_source)
    local result = execute_command(cmd)
    print(cmd)
    return result
end

function interfaces.del_interface_vrrp_unicast_source(interface_name, vrid, unicast_source)
    if interface_name == nil or vrid == nil or unicast_source == nil then
        return
    end
    local cmd = string.format("%s -c 'interface %s' -c 'no vrrp vrid %i unicast-source %s'", CLISH_CMD, interface_name, vrid, unicast_source)
    local result = execute_command(cmd)
    print(cmd)
    return result
end

function interfaces.add_interface_vrrp_virtual_ipaddress(interface_name, vrid, virtual_ipaddress)
    if interface_name == nil or vrid == nil or virtual_ipaddress == nil then
        return
    end
    local cmd = string.format("%s -c 'interface %s' -c 'vrrp vrid %i virtual_ipaddress %s'", CLISH_CMD, interface_name, vrid, virtual_ipaddress)
    print(cmd)
    local result = execute_command(cmd)
    return result
end

function interfaces.del_interface_vrrp_virtual_ipaddress(interface_name, vrid, virtual_ipaddress)
    if interface_name == nil or vrid == nil or virtual_ipaddress == nil then
        return
    end
    local cmd = string.format("%s -c 'interface %s' -c 'no vrrp vrid %i virtual_ipaddress %s'", CLISH_CMD, interface_name, vrid, virtual_ipaddress)
    print(cmd)
    local result = execute_command(cmd)
    return result
end

setmetatable(interfaces, meta)

return interfaces
