package nova.compatibility;

import java.io.ByteArrayInputStream;
import java.io.InputStream;
import java.nio.charset.StandardCharsets;
import java.time.Instant;
import java.time.LocalDate;
import java.time.ZoneId;
import java.time.ZoneOffset;
import java.util.Date;
import java.util.TimeZone;
import org.commcare.core.parse.ParseUtils;
import org.commcare.core.process.XmlFormRecordProcessor;
import org.commcare.test.utilities.TestInstanceInitializer;
import org.commcare.util.mocks.MockDataUtils;
import org.commcare.util.mocks.MockUserDataSandbox;
import org.javarosa.core.model.FormDef;
import org.javarosa.core.model.data.StringData;
import org.javarosa.core.model.instance.*;
import org.javarosa.core.model.instance.utils.InstanceUtils;
import org.javarosa.core.model.utils.DateUtils;
import org.javarosa.core.model.utils.TimezoneProvider;
import org.javarosa.core.test.FormParseInit;
import org.javarosa.test_utils.ExprEvalUtils;
import org.junit.Test;
import static org.junit.Assert.*;

/**
 * The calendar day an expression reads from a case's {@code date_opened} and {@code last_modified}, in each
 * device zone (the JVM's own, as on Android) and each Web Apps browser zone (Formplayer's provider on a UTC
 * server). A fresh restore carries HQ's text: {@code date_opened} as the UTC date in the case's update and
 * {@code date_modified} as UTC text with {@code Z} (casexml/apps/case/xml/generator.py, the shape
 * proof/hq/test_case_search.py::test_hq_restores_the_opening_timestamp_as_a_calendar_day holds). An unsynced
 * device write is stamped with the device's own offset ({@code DateUtils.formatDateTime}). Each instant here
 * falls on another day in some zone than in UTC, and the expected day is computed from java.time, never from
 * Core: the restore's UTC day, or the local write's own day.
 *
 * Nova's own form reads both through its hidden values ({@code standard-case-reads}); the direct expressions
 * read them through {@code format-date}, {@code date()} and a comparison with a date, as a case list filter,
 * sort or display reads the same casedb element.
 */
public class RestoredCaseDayRuntimeTest {
    private static final String[] INSTANTS = {"2026-01-02T03:00:00Z", "2026-01-02T20:00:00Z"};
    private static final String CASE_NAMESPACE = "http://commcarehq.org/case/transaction/v2";

    private static TreeElement node(String name, String value) {
        TreeElement n = new TreeElement(name, 0);
        if (value != null) n.setValue(new StringData(value));
        return n;
    }

    /** The zone this JVM's run reads in, with Formplayer's provider installed when the run names one. */
    private static ZoneId install(Instant clock) {
        String label = System.getProperty("nova.proof.zone.label");
        assertNotNull("This class must run through a named native zone setup", label);
        String jvmId = System.getProperty("nova.proof.zone.jvm");
        assertNotNull("The native runner did not supply the JVM zone", jvmId);
        assertEquals("The JVM was started in the wrong zone", jvmId, TimeZone.getDefault().getID());
        String providerId = System.getProperty("nova.proof.zone.provider", "");
        boolean offsetOnly = Boolean.parseBoolean(System.getProperty("nova.proof.zone.offsetOnly", "false"));
        if (providerId.isEmpty()) {
            DateUtils.setTimezoneProvider(new TimezoneProvider());
            return ZoneId.of(jvmId);
        }
        TimeZone zone = TimeZone.getTimeZone(ZoneId.of(providerId));
        int offset = zone.getOffset(clock.toEpochMilli());
        DateUtils.setTimezoneProvider(new TimezoneProvider() {
            @Override public int getTimezoneOffsetMillis() { return offset; }
            @Override public TimeZone getTimezone() { return offsetOnly ? null : zone; }
        });
        return offsetOnly ? ZoneOffset.ofTotalSeconds(offset / 1000) : ZoneId.of(providerId);
    }

    private static String restore(String stamp, String day) {
        StringBuilder xml = new StringBuilder("<OpenRosaResponse><message nature='ota_restore_success'>ok</message>"
            + "<Sync xmlns='http://commcarehq.org/sync'><restore_id>restore</restore_id></Sync>");
        for (String type : new String[]{"household", "visit"}) {
            xml.append("<case xmlns='").append(CASE_NAMESPACE).append("' case_id='").append(type)
                .append("-1' date_modified='").append(stamp).append("' user_id='u-1'><create><case_type>")
                .append(type).append("</case_type><case_name>").append(type).append(" name</case_name>")
                .append("<owner_id>u-1</owner_id></create><update><date_opened>").append(day)
                .append("</date_opened></update>");
            if (type.equals("visit")) xml.append("<index><parent case_type='household'>household-1</parent></index>");
            xml.append("</case>");
        }
        return xml.append("</OpenRosaResponse>").toString();
    }

    private static FormDef form(MockUserDataSandbox sandbox) throws Exception {
        FormDef form = new FormParseInit("/standard-case-reads/standard-case-reads.xml").getFormDef();
        form.initialize(true, new TestInstanceInitializer(sandbox) {
            @Override public InstanceRoot generateRoot(ExternalDataInstance instance) {
                if (!"commcaresession".equals(instance.getInstanceId())) return super.generateRoot(instance);
                TreeElement session = node("session", null), context = node("context", null), data = node("data", null);
                for (String key : new String[]{"deviceid", "username", "userid", "appversion"}) context.addChild(node(key, "worker"));
                context.addChild(node("drift", "0"));
                data.addChild(node("case_id", "visit-1"));
                session.addChild(context);
                session.addChild(data);
                InstanceUtils.setUpInstanceRoot(session, instance.getInstanceId(), new InstanceBase(instance.getInstanceId()));
                return new ConcreteInstanceRoot(session);
            }
        });
        return form;
    }

    private static Object eval(FormDef form, String expression) throws Exception {
        return ExprEvalUtils.xpathEval(form.getEvaluationContext(), expression);
    }

    /** Every read of one case's date gives {@code day}. */
    private static void assertReadsDay(FormDef form, String context, String caseId, String property, String day)
            throws Exception {
        String element = "instance('casedb')/casedb/case[@case_id = '" + caseId + "']/" + property;
        String next = LocalDate.parse(day).plusDays(1).toString();
        assertEquals(context + " format-date", day, eval(form, "format-date(" + element + ", '%Y-%m-%d')"));
        assertEquals(context + " date()", day, eval(form, "string(date(" + element + "))"));
        assertEquals(context + " = its day", Boolean.TRUE, eval(form, element + " = date('" + day + "')"));
        assertEquals(context + " before the next day", Boolean.TRUE, eval(form, element + " < date('" + next + "')"));
    }

    private static void assertDayNumbers(FormDef form, ZoneId reader, String day) throws Exception {
        ZoneId jvm = ZoneId.systemDefault();
        Instant midnight = LocalDate.parse(day).atStartOfDay(reader).toInstant();
        Instant epoch = LocalDate.ofEpochDay(0).atStartOfDay(jvm).toInstant();
        double days = Math.floor((midnight.toEpochMilli() - epoch.toEpochMilli()) / 86400000.0 + 0.5);
        boolean fraction = midnight.atZone(jvm).toLocalTime().toSecondOfDay() != 0;
        String path = "instance('casedb')/casedb/case[@case_id = 'visit-1']/date_opened";
        String label = reader + " on " + jvm + " " + day;
        // toDouble sees a nodeset on the path and on coalesce's final argument.
        for (String value : new String[]{path, "coalesce('', " + path + ")"}) {
            assertEquals(label + " " + value, Double.valueOf(days), eval(form, "floor(" + value + ")"));
            assertEquals(label + " " + value, Boolean.FALSE, eval(form, "abs(" + value + ") > floor(" + value + ")"));
        }
        // A non-final argument is unpacked. The consumer receives the Date.
        for (String value : new String[]{"date(" + path + ")", "coalesce(if(true(), " + path + ", ''), '')"}) {
            assertEquals(label + " " + value, Boolean.valueOf(fraction),
                eval(form, "abs(" + value + ") > floor(" + value + ")"));
        }
    }

    @Test public void aRestoredCaseReadsHqsUtcDaysAndALocalWriteReadsTheDevicesDay() throws Exception {
        boolean discriminates = false;
        try {
            for (String raw : INSTANTS) {
                Instant instant = Instant.parse(raw);
                ZoneId reader = install(instant);
                String utcDay = instant.atZone(ZoneOffset.UTC).toLocalDate().toString();
                String localDay = instant.atZone(reader).toLocalDate().toString();
                discriminates |= !utcDay.equals(localDay);
                String stamp = DateTimeText.hq(instant);
                for (boolean bulk : new boolean[]{false, true}) {
                    String context = reader + " restore of " + stamp + (bulk ? " (bulk parser)" : "");
                    MockUserDataSandbox sandbox = MockDataUtils.getStaticStorage();
                    ParseUtils.parseIntoSandbox(
                        new ByteArrayInputStream(restore(stamp, utcDay).getBytes(StandardCharsets.UTF_8)),
                        sandbox, true, bulk);
                    FormDef form = form(sandbox);
                    for (String type : new String[]{"visit", "household"}) {
                        for (String property : new String[]{"date_opened", "last_modified"}) {
                            String hidden = (String) eval(form, "string(/data/" + type + "_" + property + ")");
                            assertEquals(context + " Nova's " + type + "_" + property, utcDay, hidden.substring(0, 10));
                        }
                    }
                    assertReadsDay(form, context, "visit-1", "date_opened", utcDay);
                    assertReadsDay(form, context, "visit-1", "last_modified", utcDay);
                    assertDayNumbers(form, reader, utcDay);
                }

                String localStamp = DateUtils.formatDateTime(Date.from(instant), DateUtils.FORMAT_ISO8601);
                assertTrue(localStamp, localStamp.startsWith(localDay));
                String source;
                try (InputStream input = getClass().getResourceAsStream("/case-order/optional-case-action.xml")) {
                    assertNotNull(input);
                    source = new String(input.readAllBytes(), StandardCharsets.UTF_8);
                }
                String block = "<case xmlns='" + CASE_NAMESPACE + "' case_id='visit-1' date_modified='" + localStamp
                    + "' user_id='u-1'><create><case_name>New</case_name><case_type>visit</case_type></create></case>";
                MockUserDataSandbox sandbox = MockDataUtils.getStaticStorage();
                XmlFormRecordProcessor.process(sandbox, new ByteArrayInputStream(
                    source.replace("<!--case-block-->", block).getBytes(StandardCharsets.UTF_8)));
                FormDef form = form(sandbox);
                String context = reader + " local write of " + localStamp;
                assertReadsDay(form, context, "visit-1", "date_opened", localDay);
                assertReadsDay(form, context, "visit-1", "last_modified", localDay);
            }
        } finally {
            DateUtils.resetTimezoneProvider();
        }
        String reader = System.getProperty("nova.proof.zone.provider", "");
        if (reader.isEmpty()) reader = System.getProperty("nova.proof.zone.jvm");
        if (!reader.equals("UTC")) assertTrue("Some instant falls on another day in " + reader, discriminates);
    }

    /** HQ's restore text for an instant (dimagi/utils/parsing.py::json_format_datetime). */
    private static final class DateTimeText {
        static String hq(Instant instant) {
            return java.time.format.DateTimeFormatter.ofPattern("uuuu-MM-dd'T'HH:mm:ss.SSSSSS'Z'")
                .format(instant.atOffset(ZoneOffset.UTC));
        }
    }
}
