(function () {
  var MSG = {
    en: {
      sending: "Sending...",
      ok: "Thank you! Your inquiry has been received (Ref: {id}). Our engineers will reply shortly.",
      errValidation: "Please check required fields (Name, valid Email, Country, and Message of at least 5 characters).",
      errRate: "Too many submissions in a short time. Please wait a few minutes and try again.",
      errServer: "Submission failed due to a temporary server issue. Your input is preserved — please click Send to retry, or use the manual email link below.",
      errNet: "Network error. Your input is preserved — please check your connection and click Send to retry."
    },
    zh: {
      sending: "正在提交...",
      ok: "提交成功！我们已收到您的询盘（编号：{id}），工程师将尽快与您联系。",
      errValidation: "请检查必填项：姓名、有效邮箱、国家/地区以及不少于 5 个字符的留言内容。",
      errRate: "短时间内提交次数过多，请稍等几分钟后再试。",
      errServer: "提交失败（服务暂时异常），您填写的内容已保留，请点击按钮重试或使用下方备用方式联系。",
      errNet: "网络异常，提交未成功。您填写的内容已保留，请检查网络后点击重试。"
    },
    hi: {
      sending: "भेजा जा रहा है...",
      ok: "धन्यवाद! आपकी पूछताछ प्राप्त हो गई है (Ref: {id})। हमारे इंजीनियर शीघ्र उत्तर देंगे।",
      errValidation: "कृपया आवश्यक फ़ील्ड जाँचें (नाम, मान्य ईमेल, देश और कम से कम 5 अक्षरों का संदेश)।",
      errRate: "बहुत कम समय में कई अनुरोध। कृपया कुछ मिनट बाद पुनः प्रयास करें।",
      errServer: "अस्थायी सर्वर त्रुटि के कारण सबमिट नहीं हो सका। आपका विवरण सुरक्षित है — कृपया पुनः प्रयास करें।",
      errNet: "नेटवर्क त्रुटि। आपका विवरण सुरक्षित है — कृपया कनेक्शन जाँचकर पुनः प्रयास करें।"
    },
    es: {
      sending: "Enviando...",
      ok: "¡Gracias! Hemos recibido su consulta (Ref: {id}). Nuestros ingenieros responderán pronto.",
      errValidation: "Verifique los campos obligatorios (Nombre, correo válido, País y Mensaje de al menos 5 caracteres).",
      errRate: "Demasiados envíos en poco tiempo. Espere unos minutos e inténtelo de nuevo.",
      errServer: "Error temporal del servidor. Sus datos se conservan — haga clic para reintentar o use el enlace de correo abajo.",
      errNet: "Error de red. Sus datos se conservan — revise su conexión y vuelva a intentarlo."
    },
    ar: {
      sending: "جارٍ الإرسال...",
      ok: "شكرًا لك! تم استلام استفسارك بنجاح (المرجع: {id}). سيتواصل معك مهندسونا قريبًا.",
      errValidation: "يرجى التحقق من الحقول المطلوبة (الاسم، بريد إلكتروني صحيح، البلد، ورسالة لا تقل عن 5 أحرف).",
      errRate: "عدد كبير جدًا من المحاولات. يرجى الانتظار بضع دقائق والمحاولة مرة أخرى.",
      errServer: "تعذر الإرسال بسبب مشكلة مؤقتة في الخادم. تم الاحتفاظ ببياناتك — يرجى إعادة المحاولة.",
      errNet: "خطأ في الشبكة. تم الاحتفاظ ببياناتك — يرجى التحقق من الاتصال وإعادة المحاولة."
    },
    ru: {
      sending: "Отправка...",
      ok: "Спасибо! Ваш запрос получен (№ {id}). Наши инженеры свяжутся с вами в ближайшее время.",
      errValidation: "Проверьте обязательные поля: имя, корректный email, страна и сообщение (не менее 5 символов).",
      errRate: "Слишком много отправок за короткое время. Подождите несколько минут и повторите.",
      errServer: "Временная ошибка сервера. Введённые данные сохранены — нажмите кнопку для повторной отправки.",
      errNet: "Ошибка сети. Введённые данные сохранены — проверьте подключение и повторите отправку."
    },
    tr: {
      sending: "Gönderiliyor...",
      ok: "Teşekkürler! Talebiniz alındı (Ref: {id}). Mühendislerimiz en kısa sürede yanıt verecektir.",
      errValidation: "Lütfen zorunlu alanları kontrol edin (Ad, geçerli e-posta, Ülke ve en az 5 karakterlik mesaj).",
      errRate: "Kısa sürede çok fazla gönderim yapıldı. Lütfen birkaç dakika bekleyip tekrar deneyin.",
      errServer: "Geçici sunucu hatası nedeniyle gönderilemedi. Bilgileriniz korundu — lütfen tekrar deneyin.",
      errNet: "Ağ hatası. Bilgileriniz korundu — bağlantınızı kontrol edip tekrar deneyin."
    },
    vi: {
      sending: "Đang gửi...",
      ok: "Cảm ơn bạn! Yêu cầu của bạn đã được tiếp nhận (Mã: {id}). Kỹ sư của chúng tôi sẽ phản hồi sớm.",
      errValidation: "Vui lòng kiểm tra các trường bắt buộc (Họ tên, Email hợp lệ, Quốc gia và Nội dung tối thiểu 5 ký tự).",
      errRate: "Gửi quá nhiều lần trong thời gian ngắn. Vui lòng đợi vài phút rồi thử lại.",
      errServer: "Gửi thất bại do lỗi máy chủ tạm thời. Dữ liệu của bạn vẫn được giữ — vui lòng bấm thử lại.",
      errNet: "Lỗi kết nối mạng. Dữ liệu của bạn vẫn được giữ — vui lòng kiểm tra mạng và thử lại."
    },
    id: {
      sending: "Mengirim...",
      ok: "Terima kasih! Permintaan Anda telah diterima (Ref: {id}). Tim teknisi kami akan segera menghubungi Anda.",
      errValidation: "Periksa kolom wajib (Nama, Email valid, Negara, dan Pesan minimal 5 karakter).",
      errRate: "Terlalu banyak pengiriman dalam waktu singkat. Silakan tunggu beberapa menit lalu coba lagi.",
      errServer: "Gagal mengirim karena gangguan server sementara. Data Anda tersimpan — silakan klik kirim ulang.",
      errNet: "Gangguan jaringan. Data Anda tersimpan — periksa koneksi Anda lalu coba kirim ulang."
    },
    th: {
      sending: "กำลังส่ง...",
      ok: "ขอบคุณ! เราได้รับคำขอของคุณแล้ว (รหัส: {id}) วิศวกรของเราจะติดต่อกลับโดยเร็ว",
      errValidation: "โปรดตรวจสอบข้อมูลที่จำเป็น (ชื่อ อีเมลที่ถูกต้อง ประเทศ และข้อความอย่างน้อย 5 ตัวอักษร)",
      errRate: "ส่งคำขอถี่เกินไป โปรดรอสักครู่แล้วลองใหม่อีกครั้ง",
      errServer: "ส่งไม่สำเร็จเนื่องจากปัญหาเซิร์ฟเวอร์ชั่วคราว ข้อมูลของคุณยังอยู่ครบ โปรดกดส่งอีกครั้ง",
      errNet: "ข้อผิดพลาดเครือข่าย ข้อมูลของคุณยังอยู่ครบ โปรดตรวจสอบอินเทอร์เน็ตแล้วลองใหม่"
    },
    ur: {
      sending: "بھیجا جا رہا ہے...",
      ok: "شکریہ! آپ کی انکوائری موصول ہو گئی ہے (حوالہ: {id})۔ ہمارے انجینئرز جلد رابطہ کریں گے۔",
      errValidation: "براہ کرم لازمی خانے چیک کریں (نام، درست ای میل، ملک، اور کم از کم 5 حروف کا پیغام)۔",
      errRate: "کم وقت میں بہت زیادہ درخواستیں۔ براہ کرم چند منٹ بعد دوبارہ کوشش کریں۔",
      errServer: "عارضی سرور خرابی کی وجہ سے ارسال ناکام رہا۔ آپ کا ڈیٹا محفوظ ہے — براہ کرم دوبارہ کوشش کریں۔",
      errNet: "نیٹ ورک خرابی۔ آپ کا ڈیٹا محفوظ ہے — براہ کرم کنکشن چیک کرکے دوبارہ کوشش کریں۔"
    },
    ko: {
      sending: "전송 중...",
      ok: "감사합니다! 문의가 정상 접수되었습니다 (번호: {id}). 엔지니어가 곧 회신드리겠습니다.",
      errValidation: "필수 항목을 확인해 주세요 (이름, 올바른 이메일, 국가, 5자 이상 문의 내용).",
      errRate: "짧은 시간에 요청이 너무 많습니다. 잠시 후 다시 시도해 주세요.",
      errServer: "일시적인 서버 오류로 전송에 실패했습니다. 입력 내용은 유지되오니 다시 시도해 주세요.",
      errNet: "네트워크 오류입니다. 입력 내용은 유지되오니 연결을 확인한 뒤 다시 시도해 주세요."
    }
  };

  var form = document.getElementById("rfqForm");
  if (!form) return;

  var lang = (document.documentElement.lang || "en").toLowerCase().slice(0, 2);
  var t = MSG[lang] || MSG.en;
  var okEl = document.getElementById("formOk");
  var errEl = document.getElementById("formErr");
  var fbWrap = document.getElementById("mailtoFallbackWrap");
  var submitBtn = form.querySelector('button[type="submit"]');
  var origBtnText = submitBtn ? submitBtn.textContent : "";

  function val(id) {
    var el = document.getElementById(id);
    return el ? (el.value || "").trim() : "";
  }

  function showErr(text) {
    if (okEl) {
      okEl.classList.remove("is-on");
      okEl.style.display = "none";
    }
    if (errEl) {
      errEl.textContent = text;
      errEl.style.display = "block";
    }
    if (fbWrap) {
      fbWrap.classList.add("is-on");
      fbWrap.style.display = "block";
    }
  }

  function showOk(text) {
    if (errEl) errEl.style.display = "none";
    if (fbWrap) {
      fbWrap.classList.remove("is-on");
      fbWrap.style.display = "none";
    }
    if (okEl) {
      okEl.textContent = text;
      okEl.classList.add("is-on");
      okEl.style.display = "block";
    }
  }

  var submitting = false;

  form.addEventListener("submit", function (e) {
    e.preventDefault();
    if (submitting) return;
    if (errEl) errEl.style.display = "none";
    if (okEl) okEl.classList.remove("is-on");

    if (!form.checkValidity()) {
      form.reportValidity();
      return;
    }

    var payload = {
      name: val("f-name"),
      email: val("f-email"),
      country: val("f-country"),
      company: val("f-company"),
      whatsapp: val("f-whatsapp"),
      product: (document.getElementById("f-product") && document.getElementById("f-product").value) || "",
      message: val("f-msg"),
      website: val("f-website"),
      source_url: window.location.href,
      lang: lang
    };

    if (!payload.name || !payload.email || !payload.country || payload.message.length < 5) {
      showErr(t.errValidation);
      return;
    }

    submitting = true;
    if (submitBtn) {
      submitBtn.disabled = true;
      submitBtn.textContent = t.sending;
    }

    fetch("/api/inquiry", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload)
    })
      .then(function (res) {
        return res
          .json()
          .catch(function () { return {}; })
          .then(function (data) { return { status: res.status, data: data }; });
      })
      .then(function (r) {
        if (r.status === 200 && r.data && r.data.ok) {
          showOk(t.ok.replace("{id}", r.data.id || "-"));
          form.reset();
        } else if (r.status === 429) {
          showErr(t.errRate);
        } else if (r.status === 400) {
          showErr(t.errValidation);
        } else {
          showErr(t.errServer);
        }
      })
      .catch(function () {
        showErr(t.errNet);
      })
      .finally(function () {
        submitting = false;
        if (submitBtn) {
          submitBtn.disabled = false;
          submitBtn.textContent = origBtnText;
        }
      });
  });
})();
