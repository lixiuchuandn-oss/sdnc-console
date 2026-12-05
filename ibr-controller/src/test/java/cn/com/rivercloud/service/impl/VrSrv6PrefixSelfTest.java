package cn.com.rivercloud.service.impl;

import cn.com.rivercloud.util.exception.ServiceException;

/**
 * 无外部数据库依赖的 SRv6 SID 前缀 16-bit function 字段全 0 校验自测。
 */
public class VrSrv6PrefixSelfTest {

    private static void check(boolean cond, String msg) {
        if (!cond) {
            throw new AssertionError(msg);
        }
    }

    private static void expectValid(String prefix) {
        VrServiceImpl.validateSrv6LocatorPrefix(prefix);
    }

    private static void expectRejected(String prefix, String expectedToken) {
        try {
            VrServiceImpl.validateSrv6LocatorPrefix(prefix);
        } catch (ServiceException ex) {
            check("19000".equals(ex.getErrCode()), "期望错误码 19000，实际: " + ex.getErrCode());
            if (expectedToken != null) {
                check(ex.getMessage() != null && ex.getMessage().contains(expectedToken),
                        "期望错误文案包含「" + expectedToken + "」，实际: " + ex.getMessage());
            }
            return;
        }
        throw new AssertionError("期望拦截非法 prefix「" + prefix + "」，但通过了校验");
    }

    public static void main(String[] args) {
        expectValid("");
        expectValid("   ");
        expectValid("2100::100");
        expectValid("2400:1234::1");
        expectValid("2400:1234::100/64");
        expectValid("2100:0:1::100/48");
        expectValid("2400:0:ff00::/40");
        expectValid("2400:0:0:0:0:ff00::1/88");

        expectRejected("2100:0:0:0:1::100", "0x0001");
        expectRejected("2100:0:0:0:1::100/64", "64–79");
        expectRejected("2100:0:0:1::/48", "0x0001");
        expectRejected("2400:0:0001::/40", "0x0100");
        expectRejected("2400:0:0:0:0:0001::/88", "0x0100");
        expectRejected("2400::/32", "40–88");
        expectRejected("2400::/96", "40–88");
        expectRejected("2400::/64 block-len 32", "空格或附加参数");
        expectRejected("2100::::1", "合法 IPv6");
        expectRejected("2001:db8:1", "合法 IPv6");

        System.out.println("VrSrv6PrefixSelfTest: all checks passed");
    }
}
