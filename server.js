require('dotenv').config();
const express = require('express');
const crypto = require('crypto');
const path = require('path');

const app = express();
const PORT = process.env.PORT || 3000;
const PRICE = parseFloat(process.env.PRICE) || 29.9;
const MCHID = process.env.PAYJS_MCHID || '';
const KEY = process.env.PAYJS_KEY || '';

// 内存中记录已支付的订单号（服务端校验，重启清空但防当前运行期复用）
const paidOrders = new Set();

// 中间件
app.use(express.json());
app.use(express.urlencoded({ extended: true }));

// ============================================================
//  1. 首页 - 返回支付页面
// ============================================================
app.get('/', (req, res) => {
  res.sendFile(path.join(__dirname, 'index.html'));
});

// ============================================================
//  2. 创建订单 - 生成订单号并返回 PayJS 支付链接
// ============================================================
app.post('/api/create-order', (req, res) => {
  // 生成唯一订单号
  const now = new Date();
  const date = now.getFullYear().toString() +
    String(now.getMonth() + 1).padStart(2, '0') +
    String(now.getDate()).padStart(2, '0');
  const rand = Math.random().toString(36).substring(2, 8).toUpperCase();
  const seq = String(Date.now()).slice(-4);
  const outTradeNo = 'PAY-' + date + '-' + rand + seq;

  const totalFee = Math.round(PRICE * 100);

  if (MCHID && KEY) {
    // === PayJS 在线模式 ===
    const params = {
      mchid: MCHID,
      total_fee: totalFee,
      out_trade_no: outTradeNo,
      notify_url: `${req.protocol}://${req.get('host')}/api/notify`,
      redirect_url: `${req.protocol}://${req.get('host')}/?trade_no=${outTradeNo}`,
    };
    // 签名：按 key 排序拼接 + key
    const keys = Object.keys(params).sort();
    const signStr = keys.map(k => `${k}=${params[k]}`).join('&') + `&key=${KEY}`;
    params.sign = crypto.createHash('md5').update(signStr).digest('hex').toUpperCase();

    const query = keys.map(k => `${k}=${encodeURIComponent(params[k])}`).join('&') +
      `&sign=${encodeURIComponent(params.sign)}`;
    const payjsUrl = `https://payjs.cn/api/cashier?${query}`;

    res.json({ mode: 'payjs', out_trade_no: outTradeNo, payjs_url: payjsUrl, amount: PRICE });
  } else {
    // === 模拟支付模式（测试用，未配置 PayJS） ===
    res.json({
      mode: 'demo',
      out_trade_no: outTradeNo,
      payjs_url: '',
      amount: PRICE,
      demo_code: outTradeNo.slice(-6), // 模拟支付时用户输入的验证码
      message: '模拟模式：点击"模拟支付"即可测试'
    });
  }
});

// ============================================================
//  3. 查询支付状态 - 前端轮询调用
// ============================================================
app.get('/api/check-payment', (req, res) => {
  const outTradeNo = req.query.out_trade_no;
  if (!outTradeNo) {
    return res.json({ paid: false, message: '缺少订单号' });
  }

  // 先检查内存中是否有已支付的记录
  if (paidOrders.has(outTradeNo)) {
    return res.json({ paid: true, message: '支付成功' });
  }

  if (MCHID && KEY) {
    // === PayJS 查单 ===
    const params = { payjs_order_id: outTradeNo };
    const keys = Object.keys(params).sort();
    const signStr = keys.map(k => `${k}=${params[k]}`).join('&') + `&key=${KEY}`;
    const sign = crypto.createHash('md5').update(signStr).digest('hex').toUpperCase();

    // 调 PayJS 查单 API
    const https = require('https');
    const postData = `payjs_order_id=${encodeURIComponent(outTradeNo)}&sign=${encodeURIComponent(sign)}`;

    const options = {
      hostname: 'payjs.cn',
      path: '/api/check',
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        'Content-Length': Buffer.byteLength(postData),
      },
    };

    const reqPayJS = https.request(options, (resp) => {
      let data = '';
      resp.on('data', chunk => data += chunk);
      resp.on('end', () => {
        try {
          const result = JSON.parse(data);
          if (result.return_code === 1 && result.status === 1) {
            paidOrders.add(outTradeNo);
            res.json({ paid: true, message: '支付成功', raw: result });
          } else {
            res.json({ paid: false, message: result.msg || '未支付', raw: result });
          }
        } catch (e) {
          res.json({ paid: false, message: '查询失败' });
        }
      });
    });
    reqPayJS.on('error', () => res.json({ paid: false, message: '网络错误' }));
    reqPayJS.write(postData);
    reqPayJS.end();
  } else {
    // === 模拟模式：直接返回未支付 ===
    // 模拟支付通过 /api/simulate-pay 触发
    res.json({ paid: false, message: '模拟模式-等待支付' });
  }
});

// ============================================================
//  4. 模拟支付（仅 demo 模式可用）
// ============================================================
app.post('/api/simulate-pay', (req, res) => {
  const { out_trade_no } = req.body;
  if (!out_trade_no) {
    return res.json({ success: false, message: '缺少订单号' });
  }
  if (MCHID && KEY) {
    return res.json({ success: false, message: 'PayJS 模式下请使用真实支付' });
  }
  paidOrders.add(out_trade_no);
  res.json({ success: true, message: '模拟支付成功' });
});

// ============================================================
//  5. PayJS 异步通知（支付成功后 PayJS 会 POST 到这里）
// ============================================================
app.post('/api/notify', (req, res) => {
  // PayJS POST 表单数据
  const { out_trade_no, trade_no, sign } = req.body || {};
  if (out_trade_no && sign) {
    // 验证签名
    const params = { ...req.body };
    delete params.sign;
    const keys = Object.keys(params).sort();
    const signStr = keys.map(k => `${k}=${params[k]}`).join('&') + `&key=${KEY}`;
    const calcSign = crypto.createHash('md5').update(signStr).digest('hex').toUpperCase();

    if (calcSign === sign.toUpperCase()) {
      paidOrders.add(out_trade_no);
    }
  }
  res.status(200).send('success');
});

// ============================================================
//  启动服务器
// ============================================================
app.listen(PORT, () => {
  console.log('==========================================');
  console.log('  支付页面已启动');
  console.log('  地址: http://localhost:' + PORT);
  console.log('  模式: ' + (MCHID && KEY ? '🔴 PayJS 在线支付' : '🟢 模拟支付（测试用）'));
  console.log('  价格: ¥' + PRICE);
  console.log('==========================================');
});
