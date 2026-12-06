# النسخ الاحتياطي والاستعادة — EDAS

هذا الدليل يغطي نسخ PostgreSQL وMinIO وسجلات التدقيق، وأهداف الاستعادة، وخطوات التحقق. لا ينفّذ أي أمر على قاعدة إنتاج حقيقية؛ كل الأوامر أدناه مخصّصة لبيئة اختبار معزولة أو لنسخ قراءة فقط.

## الأهداف

| العنصر          | الهدف                                               |
| --------------- | --------------------------------------------------- |
| RPO             | الهدف ساعة واحدة. يتطلب قياس تأخر أرشيف WAL ونسخ كائنات MinIO وقاعدة الهوية في بيئة النشر |
| RTO             | 4 ساعات للاستعادة الكاملة                           |
| الاحتفاظ اليومي | 30 يومًا                                            |
| الاحتفاظ الشهري | 12 شهرًا                                            |
| سجلات التدقيق   | تُحفظ مع PostgreSQL؛ لا تُفصل عن النسخة             |

## ما يُنسخ

1. **PostgreSQL**: قاعدة `edas` كاملة، وتشمل المستخدمين والصلاحيات والمستندات و`AuditEvent` و`UserSession`.
2. **MinIO**: كائنات `documents/` و`previews/`، مع تفعيل Bucket Versioning في `docker-compose.yml` لحماية الكتابة فوق النسخ.
3. **Keycloak**: أرشيف قاعدة H2 في إعداد Compose التجريبي. في الإنتاج تُدار الهوية بقاعدة PostgreSQL دائمة وتُنسخ ضمن خطة الاستعادة الخاصة بالنشر.
4. **إعدادات النشر ومفاتيح التشفير**: احفظها في مدير أسرار مستقل عن النسخة.

## النسخة المحلية

```bash
BACKUP_DIR=/srv/edas-backups RETENTION_DAYS=30 bash scripts/backup/backup.sh
bash scripts/backup/verify.sh /srv/edas-backups/<timestamp>
```

`backup.sh` يوقف خدمات Compose العاملة بالترتيب API ثم Keycloak ثم MinIO، ويأخذ نسخة PostgreSQL وأرشيفَي MinIO وهوية Keycloak، ويكتب `SHA256SUMS` و`MANIFEST`. يعيد تشغيل الخدمات التي أوقفها قبل الرفع الخارجي ويحاول استئنافها إذا فشل النسخ. خصّص نافذة صيانة وأوقف أي عمليات كتابة خارجية أثناء أخذ النسخة. احفظ نسخة من هوية Compose قبل إعادة إنشاء حاوية Keycloak.

على Windows شُغّل السكربتان من Git Bash بمسارات بأسلوب ويندوز مع تعطيل تحويل مسارات MSYS (`MSYS_NO_PATHCONV=1`) وتمرير مسار `docker-compose.yml` بصيغة ويندوز؛ بدون ذلك فُسِّرت وسائط `-v` بشكل خاطئ. في الإنتاج (Linux) لا حاجة لذلك.

## نسخة PostgreSQL متواصلة (PITR)

في الإنتاج، شغّل `archive_mode=on` و`archive_command` إلى تخزين خارجي، مع نسخة أساس أسبوعية:

```conf
wal_level = replica
archive_mode = on
archive_command = 'test ! -f /archive/%f && cp %p /archive/%f'
archive_timeout = 900
```

خذ نسخة أساس فعلية باستخدام `pg_basebackup` دوريًا، واحتفظ بسلسلة WAL بدءًا من تلك النسخة. اختبر الاستعادة على مثيل معزول يعمل بالإصدار الرئيسي نفسه. استعد نسخة الأساس إلى مجلد بيانات جديد، واضبط `restore_command` لجلب مقاطع الأرشيف و`recovery_target_time` للتوقيت المطلوب مع المنطقة الزمنية، وأنشئ ملف `recovery.signal` قبل تشغيل المثيل. تحقّق من أن السجل يثبت بلوغ الهدف، ثم طابق معرّفات الوثائق وبصماتها مع كائنات MinIO المستعادة. وثّق زمن آخر نقطة قابلة للاستعادة لكل من قاعدة البيانات والكائنات والهوية قبل اعتماد هدف RPO.

تُستخدم نسخة `pg_dump` اليومية للاستعادة المنطقية إلى قاعدة منفصلة. يشغّل `bash scripts/backup/pitr.test.sh` تمرين PostgreSQL مصغّرًا في Docker ويتحقق من استعادة معاملة سبقت التوقيت المطلوب واستبعاد معاملة لاحقة. [دليل الاستعادة إلى نقطة زمنية](https://www.postgresql.org/docs/16/continuous-archiving.html)

## MinIO

- فعّل `put-bucket-versioning` (مفعّل في `minio-init`).
- انسخ الكائنات بـ`mc mirror --preserve` إلى موقع خارجي، أو استخدم `backup.sh` للأرشفة.
- استخدم دورة حياة لحذف النسخ القديمة فقط بعد انتهاء مدة الاحتفاظ المعتمدة.
- لا تجعل الـBucket عامًا، ولا تضع روابط كائنات دائمة في السجلات.

## الاستعادة المعزولة

1. أنشئ قاعدة جديدة `edas_restore_<date>`، لا تعدّل `edas`.
2. استعد `postgres.dump` إليها، ثم شغّل ترحيلات Prisma للتحقق من التوافق:
   `cd api && DATABASE_URL=... npx prisma migrate deploy`.
3. استعد MinIO إلى حجم جديد. في اختبار Compose، أنشئ حاوية Keycloak متوقفة، وانسخ `keycloak-data.tar` إلى `/opt/keycloak/data` بخيار `docker cp -a`، ثم شغّلها وتحقق من تسجيل الدخول بحساب أُنشئ بعد استيراد الـrealm. في الإنتاج استعد قاعدة الهوية الدائمة وفق إجراء نشرها.
4. شغّل API في بيئة منفصلة بمتغيرات تشير إلى القاعدة والـBucket الجديدين، ثم افتح مستندًا واختبر:
   - تسجيل الدخول عبر Keycloak،
   - قائمة المستندات وصلاحية `VIEW`،
   - تنزيل نسخة أصلية ومعاينة،
   - عنصر احتفاظ وحجز قانوني،
   - حدث تدقيق جديد يظهر بسلسلة hash سليمة.
5. لا توجّه المستخدمين إلى البيئة المستعادة قبل اجتياز قائمة التحقق.

### اختبار الاستعادة في CI

تُشغّل مهمة **Backup and alerting scripts** مشروعَي Docker Compose مستقلين. يرفع الاختبار ملف PDF ويُنشئ حساب موظف، ثم يتحقق من `SHA256SUMS` ويوقف الخدمات الأصلية. يستعيد PostgreSQL وMinIO وKeycloak إلى مشروع جديد ويتحقق من تسجيل الدخول بالحساب المستعاد، ومطابقة بصمة الملف، والمعاينة، وصلاحيات السماح والمنع.

يُقاس زمن الاستعادة وتُراجع صلاحية النسخ الفعلية في تدريب بيئة النشر.

### تشغيل التدريب محليًا على منافذ بديلة

كل منفذ في التدريب قابل للتغيير، فيمكن تشغيله على جهاز تعمل فيه بيئة تطوير كاملة دون إيقافها:

| المتغير | الافتراضي (CI) | الغرض |
| --- | --- | --- |
| `DRILL_POSTGRES_PORT` | `55433` | منفذ PostgreSQL على المضيف |
| `DRILL_MINIO_PORT` | `9000` | منفذ MinIO على المضيف |
| `DRILL_KEYCLOAK_PORT` | `8080` | منفذ Keycloak على المضيف |
| `DRILL_API_PORT` | `14210` | منفذ API الاختبار على المضيف |

يحوّل السكربت المنافذ إلى `DATABASE_URL` و`KEYCLOAK_ISSUER` و`MINIO_PORT` و`MINIO_PUBLIC_PORT` و`API_PUBLIC_URL` ومنافذ Compose معًا، ويضبط `KC_HOSTNAME` على منفذ Keycloak المختار حتى يطابق `iss` في الرمز المميز عنوان المصدر الذي يتحقق منه الـAPI. يفحص السكربت المنافذ الأربعة قبل البدء ويفشل برسالة واضحة إذا كان أحدها مشغولًا.

```bash
DRILL_POSTGRES_PORT=54333 DRILL_MINIO_PORT=59000 DRILL_KEYCLOAK_PORT=18080 DRILL_API_PORT=14210 \
  DRILL_ARTIFACTS_DIR="$HOME/edas-drill" bash scripts/backup/restore-drill.sh
```

- كل تشغيل ينشئ مشروعَي Compose باسم فريد (`edas-drill-source-<pid>-<run>` و`edas-drill-target-<pid>-<run>`) بأحجام جديدة، ثم يحذفهما في النهاية؛ لذلك لا تتراكم بيانات تشغيل سابق.
- ملف البيئة الفارغ يُنشأ داخل مجلد العمل المؤقت بدل `/dev/null`، والمسارات تُحوَّل بـ`cygpath -m` عند توفره، فيعمل السكربت من Git Bash على Windows بدون `MSYS_NO_PATHCONV`.
- ينشئ وضع `access-create` قسم `DRILL-ACCESS` وحساب موظف جديدًا فيه، ثم مجلدَي `PUBLIC` و`PRIVATE` ووثيقة في كل منهما. يتحقق من السماح والمنع ويكتب معرّفي الوثيقتين وبصمتيهما في `access-fixture.json`.
- بعد الاستعادة ينفّذ وضع `access-verify` الفحص نفسه على الوثيقتين المستعيدتين بالهوية نفسها، ويتأكد أن الحساب المخوّل ما زال يفتح الوثيقة المقيّدة وينزّلها ببصمة مطابقة؛ **لا تُنشأ وثائق ولا تُعدّل صلاحيات بعد الاستعادة**، والنتيجة في `access-after.json`.
- يطبع السكربت `Restore to verified open: <n>s` من بداية الاستعادة حتى أول فتح موثّق، ويحفظ نسخًا من `MANIFEST` و`SHA256SUMS` والنسخة و`fixture.json` و`access-fixture.json` و`access-after.json` في `DRILL_ARTIFACTS_DIR`.

### اختبار الحِمل المتكرر

`bash scripts/backup/restore-drill.sh benchmark` يستخدم المشروع الجديد نفسه ثم يزرع `LOAD_DOCUMENTS` وثيقة قبل القياس. عدد الوثائق يُتحقق منه بدقة (`2 + documents - ⌊documents/100⌋`)؛ لأن كل تشغيل يبدأ بمشروع فارغ، ينجح التأكيد في التشغيلات المتتالية بدل أن يفشل بسبب وثائق رفعها تشغيل سابق.

```bash
LOAD_DOCUMENTS=20000 LOAD_CONCURRENCY=8 LOAD_DURATION_SECONDS=120 LOAD_REPORT="$PWD/load.json" \
  bash scripts/backup/restore-drill.sh benchmark
```

## المراقبة والتنبيه

- تنبيه إذا تأخرت آخر نسخة ناجحة أكثر من 90 دقيقة.
- تنبيه إذا فشل `verify.sh`.
- تنبيه إذا تجاوز حجم النسخة 150% من المتوسط.
- اختبار استعادة كامل ربع سنوي، مع تسجيل النتيجة في سجل التشغيل.

## القيود الحالية

- لا توجد في المستودع بنية تخزين خارجي أو مفاتيح تشفير إنتاجية؛ يجب توفيرها من منصة النشر.
- عند ضبط `KEYCLOAK_BACKUP_DB` ينسخ `backup.sh` قاعدة هوية PostgreSQL من خادم Compose نفسه. إذا كانت الهوية على خادم مُدار مستقل، أدخل نسخته واستعادته ضمن إجراء التعافي باستخدام خدمة النسخ المعتمدة لذلك الخادم.
- الاستعادة إلى إنتاج حقيقي تتطلب موافقة صريحة وخطة صيانة معلنة.

## النسخ خارج الموقع المشفّر (0.1.1)

يستدعي `scripts/backup/backup.sh` سكربت `offsite.sh` بعد نجاح النسخة المحلية عند ضبط الحاوية الخارجية. تُشفّر ملفات PostgreSQL وMinIO وKeycloak قبل رفعها.

| المتغير | الغرض | الافتراضي |
| --- | --- | --- |
| `BACKUP_OFFSITE_BUCKET` | حاوية S3 المتوافقة (حساب/بيئة مستقلة) | فارغ = تخطٍّ صريح |
| `BACKUP_OFFSITE_PREFIX` | بادئة المفاتيح | `edas` |
| `BACKUP_OFFSITE_RETENTION_DAYS` | حذف النسخ الأقدم من N يومًا | فارغ = لا حذف |
| `BACKUP_S3_REGION` / `BACKUP_S3_ENDPOINT` | المنطقة/نقطة نهاية S3 المتوافقة | `us-east-1` / AWS |
| `BACKUP_ENCRYPTION_PASSPHRASE_FILE` | ملف عبارة التشفير (مفضّل) | — |
| `BACKUP_ENCRYPTION_PASSPHRASE` | عبارة التشفير عبر البيئة (بديل) | — |

- يُشفّر `openssl enc -aes-256-cbc -salt -pbkdf2 -iter 200000` ملفات البيانات ويرفعها بصيغة `.enc`.
- بعد الرفع يُعاد تنزيل الكائن ويُقارن `sha256` مع الملف المشفّر محليًا، ثم يُتحقق من وجود المفتاح عبر `s3api head-object`.
- الحذف وفق سياسة الاحتفاظ يحدث **بعد** نجاح كل الرفع والتحقق فقط، ولا يحدث إطلاقًا إذا كان `BACKUP_OFFSITE_RETENTION_DAYS` فارغًا أو `0`.
- غياب `BACKUP_OFFSITE_BUCKET` يطبع «skipping the off-site copy» ولا يدّعي نجاح النسخ الخارجي.
- مفاتيح الاعتماد تُقرأ من بيئة AWS (`AWS_ACCESS_KEY_ID`/`AWS_SECRET_ACCESS_KEY` أو `AWS_PROFILE`) ولا تُكتب في أي ملف داخل المستودع.

### الجدولة عبر systemd

الوحدات في `infra/systemd/`:

```bash
sudo install -d -o edas -g edas /srv/edas-backups
sudo install -d -m 0750 /etc/edas
sudo install -m 0640 -o root -g edas infra/systemd/backup.env.example /etc/edas/backup.env
sudo install -m 0644 infra/systemd/edas-backup.service infra/systemd/edas-backup-verify.service /etc/systemd/system/
sudo install -m 0644 infra/systemd/edas-backup.timer infra/systemd/edas-backup-verify.timer /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now edas-backup.timer edas-backup-verify.timer
systemctl list-timers 'edas-*'
```

- `edas-backup.timer`: يوميًا 02:15 مع تأخير عشوائي 15 دقيقة و`Persistent=true` لتعويض فوات النافذة.
- `edas-backup-verify.timer`: تدريب استعادة أسبوعي (الأحد 05:00) عبر `verify-latest.sh`.
- المستخدم `edas` يحتاج عضوية `docker`، وملف `/etc/edas/backup.env` بصلاحية `0640`.

### التحقق من نسخة مشفّرة

```bash
export BACKUP_ENCRYPTION_PASSPHRASE_FILE=/etc/edas/backup-passphrase
bash scripts/backup/verify.sh /srv/edas-backups/<timestamp>
```

`verify.sh` يفك التشفير إلى مجلد مؤقت، يتحقق من `SHA256SUMS`، يستعيد في قاعدة `edas_verify_*` معزولة، ويحذفها عند الخروج. لا تُطبع عبارة التشفير.

### تمرين الاستعادة من S3 وقياس التعافي

- شغّل `bash scripts/backup/restore-drill.sh offsite-local` لاختبار التشفير والرفع والتنزيل والاستعادة عبر خادم MinIO مؤقت، مع Keycloak على قاعدة PostgreSQL مستقلة عن قاعدة التطبيق. يتحقق التمرين من دخول الحساب المستعاد والملفات والصلاحيات.
- شغّل `bash scripts/backup/restore-drill.sh offsite` بعد إعداد AWS CLI وحاوية اختبار معتمدة وعبارة التشفير. يستخدم التمرين بيانات اصطناعية ومفتاحًا تحت `<prefix>/drills/<run>` ويترك النسخة في الحاوية للرجوع إليها.
- لتنزيل نسخة مشفّرة كاملة والتحقق منها، شغّل `bash scripts/backup/offsite-restore.sh <timestamp> <new-output-directory>` باستخدام إعدادات الحاوية وعبارة التشفير نفسها. خصّص مجلد عمل مقيد الوصول للملفات المفكوكة.
- يحسب `recovery-timing.json` عمر نقطة النسخ عند بدء الاستعادة، والزمن من بدء التنزيل حتى اكتمال فحوص الدخول والوصول. لتوثيق RPO ساعة وRTO أربع ساعات على بيئة النشر، استخدم بيانات وعبء عمل ممثلين للإنتاج، وحدّد وقت الانقطاع التجريبي وآخر كتابة مستعادة عبر قاعدة التطبيق والهوية وكائنات MinIO. أرفق نتيجة التوقيت وبصمات التحقق في سجل التشغيل.
