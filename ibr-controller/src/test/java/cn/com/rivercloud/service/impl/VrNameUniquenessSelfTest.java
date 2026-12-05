package cn.com.rivercloud.service.impl;

import cn.com.rivercloud.bean.VrDeviceBean;
import cn.com.rivercloud.dao.VrDao;
import cn.com.rivercloud.util.exception.ServiceException;
import cn.com.rivercloud.util.result.ApiPageModeResult;
import com.alibaba.fastjson.JSONObject;
import com.mongodb.DBObject;
import org.jongo.marshall.jackson.JacksonMapper;
import org.jongo.query.BsonQueryFactory;

import java.util.Arrays;
import java.util.Collections;
import java.util.List;
import java.util.regex.Pattern;

/**
 * 无外部 MongoDB 依赖的源头防重名核心逻辑自测：
 * javac / mvn test-compile 后可直接 java 运行验证。
 */
public class VrNameUniquenessSelfTest {

    private static void check(boolean cond, String msg) {
        if (!cond) {
            throw new AssertionError(msg);
        }
    }

    private static VrDeviceBean bean(String uuid, String name, String healthStatus) {
        VrDeviceBean b = new VrDeviceBean();
        b.setUuid(uuid);
        b.setName(name);
        b.setHealthStatus(healthStatus);
        return b;
    }

    public static void main(String[] args) {
        // 1. escapeMongoRegex 与 buildExactNameRegex 处理特殊正则符号及真 Jongo 查询序列化
        String escaped = VrDao.escapeMongoRegex("vr-ce[1].(a+b)?*$^|\\{}");
        check("vr-ce\\[1\\]\\.\\(a\\+b\\)\\?\\*\\$\\^\\|\\\\\\{\\}".equals(escaped),
                "escapeMongoRegex 结果异常: " + escaped);

        String literalRegex = VrDao.buildExactNameRegex("vr-ce[1].*");
        Pattern compiled = Pattern.compile(literalRegex, Pattern.CASE_INSENSITIVE);
        check(compiled.matcher("  VR-CE[1].* ").matches(), "buildExactNameRegex 应精确匹配去空格/大小写变体");
        check(!compiled.matcher("vr-ce1x").matches(), "buildExactNameRegex 不应被正则通配符误匹配");
        check(!compiled.matcher("vr-ce[1].*-2").matches(), "buildExactNameRegex 不应子串误匹配");

        BsonQueryFactory qf = new BsonQueryFactory(new JacksonMapper.Builder().build().getMarshaller());
        DBObject queryObj = qf.createQuery("{name: {$regex: #, $options: 'i'}}", literalRegex).toDBObject();
        Object nameClause = queryObj.get("name");
        check(nameClause instanceof Pattern
                        && literalRegex.equals(((Pattern) nameClause).pattern())
                        && ((((Pattern) nameClause).flags() & Pattern.CASE_INSENSITIVE) != 0),
                "Jongo 1.4.0 正则查询序列化异常: " + queryObj);

        List<VrDeviceBean> existing = Arrays.asList(
                bean("uuid-online", "vr-CE1", "ONLINE"),
                bean("uuid-offline", "vr-CE2", "OFFLINE")
        );

        // 2. 同 uuid 更新同名或改大小写放行
        check(VrInServiceImpl.findNameConflict(existing, "vr-ce1", "uuid-online") == null,
                "同 uuid 改变大小写应放行");
        check(VrInServiceImpl.findNameConflict(existing, "  VR-CE2 ", "uuid-offline") == null,
                "同 uuid 带空格更新应放行");

        // 3. 不同 uuid 命中 ONLINE / OFFLINE（忽略大小写 + 去首尾空格）均拦截
        VrDeviceBean hitOnline = VrInServiceImpl.findNameConflict(existing, " vr-ce1 ", "uuid-new");
        check(hitOnline != null && "uuid-online".equals(hitOnline.getUuid()),
                "不同 uuid 命中 ONLINE 应拦截");

        VrDeviceBean hitOffline = VrInServiceImpl.findNameConflict(existing, "VR-CE2", "uuid-new");
        check(hitOffline != null && "uuid-offline".equals(hitOffline.getUuid()),
                "不同 uuid 命中 OFFLINE 应拦截");

        // 4. 空 uuid 预检命中已有实例拦截
        VrDeviceBean hitEmptyUuid = VrInServiceImpl.findNameConflict(existing, "vr-ce1", "");
        check(hitEmptyUuid != null && "uuid-online".equals(hitEmptyUuid.getUuid()),
                "空 uuid 预检应命中冲突");

        // 5. buildCheckNameResult 输出结构校验
        JSONObject okResp = VrInServiceImpl.buildCheckNameResult(
                new ApiPageModeResult(), existing, "vr-fresh", "uuid-new");
        JSONObject okData = okResp.getJSONObject("data");
        check(Boolean.TRUE.equals(okData.getBoolean("available")), "新名称 available 应为 true");

        JSONObject conflictResp = VrInServiceImpl.buildCheckNameResult(
                new ApiPageModeResult(), existing, "VR-ce2", "uuid-new");
        JSONObject conflictData = conflictResp.getJSONObject("data");
        check(Boolean.FALSE.equals(conflictData.getBoolean("available")), "冲突名称 available 应为 false");
        check("uuid-offline".equals(conflictData.getString("conflictUuid")), "conflictUuid 应为 uuid-offline");
        check("OFFLINE".equals(conflictData.getString("conflictHealthStatus")), "conflictHealthStatus 应为 OFFLINE");

        // 6. 空名称抛 VM19000 ServiceException
        boolean threwEmpty = false;
        try {
            VrInServiceImpl.buildCheckNameResult(new ApiPageModeResult(), Collections.<VrDeviceBean>emptyList(), "   ", "u1");
        } catch (ServiceException ex) {
            threwEmpty = "19000".equals(ex.getErrCode());
        }
        check(threwEmpty, "空 name 应抛出 code=19000 的 ServiceException");

        System.out.println("VrNameUniquenessSelfTest: all checks passed");
    }
}
