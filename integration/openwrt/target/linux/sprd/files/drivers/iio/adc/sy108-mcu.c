// SPDX-License-Identifier: GPL-2.0-only
/*
 * SY108 board CS32G020 MCU serdev driver (UART @ 115200 8N1).
 *
 * Supports:
 *   - Stock 0xAA 0x60 runtime frames: ADC (01/10), GPIO set/get (02/20, 03/30),
 *     poweroff ACK on reboot notifier (04/40), sleep (05/50), version (06/60),
 *     nearby (08/80), USB reset ACK (0A/A0).
 *   - Extended Type-C/USB role negotiation frames (0E/E0 events, 0F/F0 control)
 *     bridged to dwc3-sprd via a standard kernel extcon_dev.
 *   - Safe locked LDROM IAP access (/dev/sy108_mcu) for backup & firmware update.
 */
#include <linux/completion.h>
#include <linux/delay.h>
#include <linux/extcon-provider.h>
#include <linux/fs.h>
#include <linux/gpio/consumer.h>
#include <linux/iio/iio.h>
#include <linux/miscdevice.h>
#include <linux/module.h>
#include <linux/mutex.h>
#include <linux/netdevice.h>
#include <linux/of.h>
#include <linux/of_platform.h>
#include <linux/platform_device.h>
#if __has_include(<linux/power/sc2730-usb-charger.h>)
#include <linux/power/sc2730-usb-charger.h>
#define SY108_HAS_SPRD_CHARGER 1
#else
/* The sy108 7.3 tree carries no SC2730 charger block: charger-type probing is
 * compiled out and dual-sink preference falls back to PD signalling only. */
#define SY108_HAS_SPRD_CHARGER 0
#endif
#include <linux/reboot.h>
#include <linux/regmap.h>
#include <linux/serdev.h>
#include <linux/spinlock.h>
#include <linux/uaccess.h>
#include <linux/unaligned.h>
#include <linux/usb/typec.h>
#include <linux/workqueue.h>
#include <net/net_namespace.h>

#include "sy108_mcu_uapi.h"

#define SY108_FRAME_MAX 71
#define SY108_EVENT_MAX 16
#define SY108_TIMEOUT msecs_to_jiffies(2000)

struct sy108_event {
	u64 sequence;
	u8 minor;
	u8 arg[4];
};

struct sy108_mcu;

struct sy108_typec_port {
	struct sy108_mcu *mcu;
	u8 port_id; /* SY108_MCU_PORT_A or SY108_MCU_PORT_B */
	struct typec_port *port;
	struct typec_partner *partner;
	bool registered;
	bool partner_pd;
};

struct sy108_mcu {
	struct serdev_device *serdev;
	struct miscdevice miscdev;
	struct extcon_dev *edev;
	struct iio_dev *indio;
	struct regmap *pmic;
	struct mutex command_lock;
	struct mutex typec_lock;
	spinlock_t rx_lock;
	struct completion response;
	struct completion iap_done;
	struct work_struct event_work;
	struct delayed_work init_work;
	struct delayed_work dual_sink_work;
	struct notifier_block reboot;
	struct sy108_typec_port ports[2];

	u8 stream[SY108_FRAME_MAX];
	unsigned int used;
	struct sy108_event events[SY108_EVENT_MAX];
	struct sy108_event last_event, poweroff;
	u64 next_event;
	unsigned int event_head, event_count;

	bool waiting, stopping, orphan_reply, misc_registered;
	bool dual_sink_probed;
	u8 expected, expected_len, expected_channel;
	u8 reply[64];
	int response_error, link_error;

	/* IAP raw transfer state (guarded by command_lock + rx_lock) */
	bool in_iap;
	bool iap_waiting;
	struct file *iap_owner;
	u8 iap_ring[4096];
	unsigned int iap_head;
	unsigned int iap_tail;
	u8 iap_expected;
	u8 init_retries;

	/* Cached Type-C / USB state from MCU */
	u8 usb_role;
	u8 typec_state;
	u8 vbus_out;
	u8 pd_contract;
	u8 last_active_port;
	char cached_ver[65];

	/* Telemetry counters */
	u64 rx_bytes, valid_frames, bad_frames, requests, timeouts;
	u64 poweroff_events, usb_reset_events, role_events;
	u64 ack_attempts, ack_failures, last_ack_seq;
	int last_ack_error;
};

static const unsigned int sy108_extcon_cable[] = {
	EXTCON_USB,
	EXTCON_USB_HOST,
	EXTCON_NONE,
};

static const char *sy108_role_name(u8 role)
{
	switch (role) {
	case SY108_MCU_USB_ROLE_HOST:
		return "host";
	case SY108_MCU_USB_ROLE_DEVICE:
		return "device";
	default:
		return "none";
	}
}

static const char *sy108_port_name(u8 port, bool for_pref)
{
	switch (port) {
	case SY108_MCU_PORT_A:
		return "outer-A";
	case SY108_MCU_PORT_B:
		return "inner-B";
	default:
		return for_pref ? "auto" : "none";
	}
}

static int sy108_parse_port_token(const char *tok, u8 *port)
{
	if (!strcmp(tok, "auto")) {
		*port = SY108_MCU_PORT_AUTO;
		return 0;
	}
	if (!strcmp(tok, "a") || !strcmp(tok, "outer") ||
	    !strcmp(tok, "outer-a") || !strcmp(tok, "typeca")) {
		*port = SY108_MCU_PORT_A;
		return 0;
	}
	if (!strcmp(tok, "b") || !strcmp(tok, "inner") ||
	    !strcmp(tok, "inner-b") || !strcmp(tok, "typecb") ||
	    !strcmp(tok, "phone")) {
		*port = SY108_MCU_PORT_B;
		return 0;
	}
	return -EINVAL;
}

static size_t sy108_encode(u8 minor, const u8 *payload, unsigned int len,
			   u8 *frame)
{
	unsigned int i;
	u8 sum = 0;

	frame[0] = 0xaa;
	frame[1] = 0x60;
	put_unaligned_le16(len + 7, frame + 2);
	frame[4] = minor;
	frame[5] = len;
	if (len)
		memcpy(frame + 6, payload, len);
	for (i = 0; i < len + 6; i++)
		sum += frame[i];
	frame[len + 6] = sum;
	return len + 7;
}

static int sy108_write_all(struct serdev_device *serdev, const u8 *buf,
			   size_t len, unsigned long timeout_jiffies)
{
	int ret;

	ret = serdev_device_write(serdev, buf, len, timeout_jiffies);
	if (ret < 0)
		return ret;
	if ((size_t)ret != len)
		return -EIO;
	serdev_device_wait_until_sent(serdev, timeout_jiffies);
	return 0;
}

static int sy108_request_timeout(struct sy108_mcu *mcu, u8 minor,
				 const u8 *payload, unsigned int len,
				 u8 expected, unsigned int expected_len,
				 u8 *reply, unsigned long timeout);

static bool sy108_usb0_carrier_up(void)
{
	struct net_device *ndev;
	bool up;

	ndev = dev_get_by_name(&init_net, "usb0");
	if (!ndev)
		return false;
	up = netif_running(ndev) && netif_carrier_ok(ndev);
	dev_put(ndev);
	return up;
}

static void sy108_sync_typec_port_one(struct sy108_typec_port *tp,
				      bool attached, bool is_source,
				      bool is_host, bool is_pd)
{
	if (!tp->registered || !tp->port)
		return;

	if (attached) {
		if (!tp->partner || tp->partner_pd != is_pd) {
			struct typec_partner_desc desc = {
				.usb_pd = is_pd ? 1U : 0U,
			};

			if (tp->partner) {
				typec_unregister_partner(tp->partner);
				tp->partner = NULL;
			}
			tp->partner = typec_register_partner(tp->port, &desc);
			if (IS_ERR(tp->partner))
				tp->partner = NULL;
			else
				tp->partner_pd = is_pd;
		}
		typec_set_pwr_role(tp->port,
				   is_source ? TYPEC_SOURCE : TYPEC_SINK);
		typec_set_data_role(tp->port,
				    is_host ? TYPEC_HOST : TYPEC_DEVICE);
		typec_set_pwr_opmode(tp->port,
				     is_pd ? TYPEC_PWR_MODE_PD :
					     TYPEC_PWR_MODE_USB);
	} else {
		if (tp->partner) {
			typec_unregister_partner(tp->partner);
			tp->partner = NULL;
		}
		tp->partner_pd = false;
		typec_set_pwr_role(tp->port, TYPEC_SINK);
		typec_set_data_role(tp->port, TYPEC_DEVICE);
		typec_set_pwr_opmode(tp->port, TYPEC_PWR_MODE_USB);
	}
}

static void sy108_sync_typec_ports(struct sy108_mcu *mcu, u8 role,
				   u8 typec_state, u8 vbus_out, u8 pd_contract)
{
	u8 active = SY108_MCU_ACTIVE_PORT(typec_state);
	bool a_att = SY108_MCU_A_ATTACHED(typec_state);
	bool b_att = SY108_MCU_B_ATTACHED(typec_state);
	u8 a_dev = SY108_MCU_A_DEV_TYPE(vbus_out);
	u8 b_role = SY108_MCU_B_ROLE(vbus_out);
	bool a_src = SY108_MCU_VBUS_A(vbus_out) || a_dev == 3;
	bool b_src = SY108_MCU_VBUS_B(vbus_out) ||
		     b_role == SY108_MCU_USB_ROLE_HOST;
	bool a_host = (active == SY108_MCU_PORT_A) ?
		      (role == SY108_MCU_USB_ROLE_HOST) : a_src;
	bool b_host = (active == SY108_MCU_PORT_B) ?
		      (role == SY108_MCU_USB_ROLE_HOST) : b_src;
	bool a_pd = SY108_MCU_A_IS_PD(pd_contract);

	mutex_lock(&mcu->typec_lock);
	sy108_sync_typec_port_one(&mcu->ports[0], a_att, a_src, a_host, a_pd);
	sy108_sync_typec_port_one(&mcu->ports[1], b_att, b_src, b_host, false);
	mutex_unlock(&mcu->typec_lock);
}

static void sy108_apply_role_state(struct sy108_mcu *mcu, u8 role,
				   u8 typec_state, u8 vbus_out, int pd_contract)
{
	unsigned long flags;
	bool host = (role == SY108_MCU_USB_ROLE_HOST);
	bool device = (role == SY108_MCU_USB_ROLE_DEVICE);
	u8 active = SY108_MCU_ACTIVE_PORT(typec_state);
	bool a_att = SY108_MCU_A_ATTACHED(typec_state);
	bool b_att = SY108_MCU_B_ATTACHED(typec_state);
	u8 target = SY108_MCU_TARGET_PORT(typec_state);
	u8 prev_active;
	u8 eff_pd;

	spin_lock_irqsave(&mcu->rx_lock, flags);
	prev_active = mcu->last_active_port;
	mcu->usb_role = role;
	mcu->typec_state = typec_state;
	mcu->vbus_out = vbus_out;
	if (pd_contract >= 0)
		mcu->pd_contract = (u8)pd_contract;
	eff_pd = mcu->pd_contract;
	mcu->last_active_port = active;
	if (!a_att || !b_att)
		mcu->dual_sink_probed = false;
	spin_unlock_irqrestore(&mcu->rx_lock, flags);

	sy108_sync_typec_ports(mcu, role, typec_state, vbus_out, eff_pd);

	if (mcu->edev) {
		union extcon_property_value ss_val = {
			.intval = (active == SY108_MCU_PORT_B) ? 1 : 0,
		};
		bool cur_usb = extcon_get_state(mcu->edev, EXTCON_USB) > 0;
		bool cur_host =
			extcon_get_state(mcu->edev, EXTCON_USB_HOST) > 0;

		extcon_set_property(mcu->edev, EXTCON_USB,
				    EXTCON_PROP_USB_SS, ss_val);

		/* Clear outgoing role before asserting incoming role to avoid VBUS/ID races */
		if (host) {
			if (cur_usb)
				extcon_set_state_sync(mcu->edev, EXTCON_USB,
						      false);
			if (!cur_host)
				extcon_set_state_sync(mcu->edev,
						      EXTCON_USB_HOST, true);
		} else if (device) {
			if (cur_host)
				extcon_set_state_sync(mcu->edev,
						      EXTCON_USB_HOST, false);
			if (!cur_usb)
				extcon_set_state_sync(mcu->edev, EXTCON_USB,
						      true);
			else if (prev_active != active)
				extcon_sync(mcu->edev, EXTCON_USB);
		} else {
			if (cur_host)
				extcon_set_state_sync(mcu->edev,
						      EXTCON_USB_HOST, false);
			if (cur_usb)
				extcon_set_state_sync(mcu->edev, EXTCON_USB,
						      false);
		}
	}

	if (!READ_ONCE(mcu->stopping) && !READ_ONCE(mcu->in_iap)) {
		if (device && a_att && b_att && target == SY108_MCU_PORT_AUTO)
			mod_delayed_work(system_wq, &mcu->dual_sink_work,
					 msecs_to_jiffies(400));
		else
			cancel_delayed_work(&mcu->dual_sink_work);
	}
}

static void sy108_handle_frame(struct sy108_mcu *mcu, const u8 *frame)
{
	u8 minor = frame[4], len = frame[5];

	lockdep_assert_held(&mcu->rx_lock);
	mcu->valid_frames++;

	/* Unsolicited events from MCU */
	if ((minor == SY108_MCU_CMD_POWEROFF_REQ && !len) ||
	    (minor == SY108_MCU_CMD_RESET_USB_REQ && len == 1) ||
	    (minor == SY108_MCU_CMD_ROLE_EVENT && len >= 1 && len <= 4)) {
		if (mcu->event_count == SY108_EVENT_MAX) {
			mcu->link_error = -EOVERFLOW;
		} else {
			struct sy108_event *event =
				&mcu->events[(mcu->event_head +
					      mcu->event_count++) %
					     SY108_EVENT_MAX];

			*event = (struct sy108_event){
				.sequence = ++mcu->next_event,
				.minor = minor,
			};
			if (len)
				memcpy(event->arg, frame + 6, len);
			if (minor == SY108_MCU_CMD_POWEROFF_REQ)
				mcu->poweroff_events++;
			else if (minor == SY108_MCU_CMD_RESET_USB_REQ)
				mcu->usb_reset_events++;
			else
				mcu->role_events++;
			schedule_work(&mcu->event_work);
		}
		return;
	}

	/* SY108_MCU_V07+ echoes the ADC channel in payload[0] */
	if (minor == 0x10 && len == 4 && mcu->waiting &&
	    frame[6] != mcu->expected_channel)
		return;

	if (mcu->orphan_reply && minor == mcu->expected &&
	    len == mcu->expected_len) {
		mcu->orphan_reply = false;
		if (mcu->link_error == -ETIMEDOUT)
			mcu->link_error = 0;
		return;
	}

	if (mcu->waiting && minor == mcu->expected &&
	    (len == mcu->expected_len ||
	     (mcu->expected == 0xe0 && len >= 1 && len <= 4) ||
	     (mcu->expected == 0xf0 && len >= 1 && len <= 4))) {
		u8 copy_len = min_t(u8, len, sizeof(mcu->reply));

		memset(mcu->reply, 0, sizeof(mcu->reply));
		memcpy(mcu->reply, frame + 6, copy_len);
		mcu->response_error = 0;
		mcu->waiting = false;
		complete(&mcu->response);
	}
}

static size_t sy108_receive(struct serdev_device *serdev, const u8 *data,
			    size_t count)
{
	struct sy108_mcu *mcu = serdev_device_get_drvdata(serdev);
	unsigned long flags;
	size_t n;

	spin_lock_irqsave(&mcu->rx_lock, flags);
	if (mcu->stopping)
		goto out;
	mcu->rx_bytes += count;

	if (mcu->in_iap) {
		for (n = 0; n < count; n++) {
			if ((mcu->iap_tail - mcu->iap_head) < sizeof(mcu->iap_ring))
				mcu->iap_ring[mcu->iap_tail++ & (sizeof(mcu->iap_ring) - 1)] =
					data[n];
		}
		if (mcu->iap_waiting &&
		    (mcu->iap_tail - mcu->iap_head) >= mcu->iap_expected) {
			mcu->iap_waiting = false;
			complete(&mcu->iap_done);
		}
		goto out;
	}

	for (n = 0; n < count; n++) {
		if (mcu->used >= SY108_FRAME_MAX) {
			mcu->bad_frames++;
			mcu->used = 0;
		}
		mcu->stream[mcu->used++] = data[n];
		for (;;) {
			unsigned int total, i;
			u8 sum = 0;

			if (!mcu->used)
				break;
			if (mcu->stream[0] != 0xaa ||
			    (mcu->used > 1 && mcu->stream[1] != 0x60))
				goto discard;
			if (mcu->used < 4)
				break;
			total = get_unaligned_le16(mcu->stream + 2);
			if (total < 7 || total > SY108_FRAME_MAX ||
			    (mcu->used >= 6 && total != mcu->stream[5] + 7))
				goto invalid;
			if (mcu->used < total)
				break;
			for (i = 0; i + 1 < total; i++)
				sum += mcu->stream[i];
			if (sum != mcu->stream[total - 1])
				goto invalid;
			sy108_handle_frame(mcu, mcu->stream);
			mcu->used -= total;
			memmove(mcu->stream, mcu->stream + total, mcu->used);
			continue;
invalid:
			mcu->bad_frames++;
discard:
			mcu->used--;
			memmove(mcu->stream, mcu->stream + 1, mcu->used);
		}
	}
out:
	spin_unlock_irqrestore(&mcu->rx_lock, flags);
	return count;
}

static const struct serdev_device_ops sy108_serdev_ops = {
	.receive_buf = sy108_receive,
	.write_wakeup = serdev_device_write_wakeup,
};

static int sy108_request_timeout(struct sy108_mcu *mcu, u8 minor,
				 const u8 *payload, unsigned int len,
				 u8 expected, unsigned int expected_len,
				 u8 *reply, unsigned long timeout)
{
	u8 frame[SY108_FRAME_MAX];
	size_t frame_len;
	unsigned long flags;
	int ret;

	if (len > 64 || expected_len > 64)
		return -EINVAL;

	frame_len = sy108_encode(minor, payload, len, frame);
	mutex_lock(&mcu->command_lock);

	if (mcu->in_iap) {
		mutex_unlock(&mcu->command_lock);
		return -EBUSY;
	}

	spin_lock_irqsave(&mcu->rx_lock, flags);
	if (mcu->stopping) {
		spin_unlock_irqrestore(&mcu->rx_lock, flags);
		mutex_unlock(&mcu->command_lock);
		return -ESHUTDOWN;
	}
	mcu->requests++;
	mcu->orphan_reply = false;
	mcu->waiting = true;
	mcu->expected = expected;
	mcu->expected_len = expected_len;
	mcu->expected_channel = (minor == SY108_MCU_CMD_ADC_GET && len) ?
				payload[0] : 0;
	mcu->response_error = -ETIMEDOUT;
	reinit_completion(&mcu->response);
	spin_unlock_irqrestore(&mcu->rx_lock, flags);

	ret = sy108_write_all(mcu->serdev, frame, frame_len, timeout);
	if (ret) {
		spin_lock_irqsave(&mcu->rx_lock, flags);
		mcu->waiting = false;
		mcu->link_error = ret;
		spin_unlock_irqrestore(&mcu->rx_lock, flags);
		mutex_unlock(&mcu->command_lock);
		return ret;
	}

	if (!wait_for_completion_timeout(&mcu->response, timeout)) {
		spin_lock_irqsave(&mcu->rx_lock, flags);
		if (mcu->waiting) {
			mcu->waiting = false;
			mcu->orphan_reply = true;
			mcu->timeouts++;
			mcu->link_error = -ETIMEDOUT;
			ret = -ETIMEDOUT;
		} else {
			ret = mcu->response_error;
			if (!ret && expected_len)
				memcpy(reply, mcu->reply, expected_len);
		}
		spin_unlock_irqrestore(&mcu->rx_lock, flags);
		mutex_unlock(&mcu->command_lock);
		return ret;
	}

	spin_lock_irqsave(&mcu->rx_lock, flags);
	ret = mcu->response_error;
	if (!ret && expected_len)
		memcpy(reply, mcu->reply, expected_len);
	spin_unlock_irqrestore(&mcu->rx_lock, flags);
	mutex_unlock(&mcu->command_lock);
	return ret;
}

static int sy108_request(struct sy108_mcu *mcu, u8 minor, const u8 *payload,
			 unsigned int len, u8 expected,
			 unsigned int expected_len, u8 *reply)
{
	return sy108_request_timeout(mcu, minor, payload, len, expected,
				     expected_len, reply, SY108_TIMEOUT);
}

static void sy108_send_ack(struct sy108_mcu *mcu, struct sy108_event *event)
{
	u8 frame[SY108_FRAME_MAX];
	u8 ack_payload = 0;
	const u8 *pay = NULL;
	unsigned int pay_len = 0;
	u8 ack_minor;
	size_t len;
	int ret;

	if (event->minor == SY108_MCU_CMD_POWEROFF_REQ) {
		ack_minor = 0x40;
	} else if (event->minor == SY108_MCU_CMD_RESET_USB_REQ) {
		ack_minor = 0xa0;
		pay = &ack_payload;
		pay_len = 1;
	} else if (event->minor == SY108_MCU_CMD_ROLE_EVENT) {
		ack_minor = 0xe0;
		ack_payload = event->arg[0];
		pay = &ack_payload;
		pay_len = 1;
	} else {
		return;
	}

	len = sy108_encode(ack_minor, pay, pay_len, frame);
	mutex_lock(&mcu->command_lock);
	if (mcu->in_iap) {
		mutex_unlock(&mcu->command_lock);
		return;
	}
	mcu->ack_attempts++;
	mcu->last_ack_seq = event->sequence;
	ret = sy108_write_all(mcu->serdev, frame, len, SY108_TIMEOUT);
	mcu->last_ack_error = ret;
	if (ret) {
		mcu->ack_failures++;
		mcu->link_error = ret;
	}
	mutex_unlock(&mcu->command_lock);
}

static void sy108_events(struct work_struct *work)
{
	struct sy108_mcu *mcu = container_of(work, struct sy108_mcu, event_work);
	unsigned long flags;

	for (;;) {
		struct sy108_event event;
		char ev_buf[32];
		char role_buf[32];
		char *envp[3] = { ev_buf, NULL, NULL };

		spin_lock_irqsave(&mcu->rx_lock, flags);
		if (mcu->stopping || !mcu->event_count) {
			spin_unlock_irqrestore(&mcu->rx_lock, flags);
			return;
		}
		event = mcu->events[mcu->event_head];
		mcu->event_head = (mcu->event_head + 1) % SY108_EVENT_MAX;
		mcu->event_count--;
		mcu->last_event = event;
		if (event.minor == SY108_MCU_CMD_POWEROFF_REQ)
			mcu->poweroff = event;
		spin_unlock_irqrestore(&mcu->rx_lock, flags);

		if (event.minor == SY108_MCU_CMD_POWEROFF_REQ) {
			snprintf(ev_buf, sizeof(ev_buf), "MCU_EVENT=poweroff");
			kobject_uevent_env(&mcu->serdev->dev.kobj, KOBJ_CHANGE,
					   envp);
			continue;
		}

		if (event.minor == SY108_MCU_CMD_ROLE_EVENT) {
			sy108_apply_role_state(mcu, event.arg[0], event.arg[1],
					       event.arg[2], event.arg[3]);
			sy108_send_ack(mcu, &event);
			snprintf(ev_buf, sizeof(ev_buf), "MCU_EVENT=usb-role");
			snprintf(role_buf, sizeof(role_buf), "USB_ROLE=%s",
				 sy108_role_name(event.arg[0]));
			envp[1] = role_buf;
			kobject_uevent_env(&mcu->serdev->dev.kobj, KOBJ_CHANGE,
					   envp);
			continue;
		}

		if (event.minor == SY108_MCU_CMD_RESET_USB_REQ) {
			sy108_send_ack(mcu, &event);
			snprintf(ev_buf, sizeof(ev_buf), "MCU_EVENT=usb-reset");
			kobject_uevent_env(&mcu->serdev->dev.kobj, KOBJ_CHANGE,
					   envp);
		}
	}
}

static void sy108_init_probe_work(struct work_struct *work)
{
	struct sy108_mcu *mcu = container_of(work, struct sy108_mcu,
					     init_work.work);
	u8 ver[65];
	u8 role_rsp[4] = { 0 };
	int ver_ret, role_ret;

	memset(ver, 0, sizeof(ver));
	ver_ret = sy108_request_timeout(mcu, SY108_MCU_CMD_VERSION_GET, NULL, 0,
					0x60, 64, ver, msecs_to_jiffies(800));
	if (!ver_ret) {
		unsigned long flags;
		unsigned int i;

		ver[64] = '\0';
		for (i = 0; ver[i]; i++)
			if (ver[i] < 32 || ver[i] > 126)
				ver[i] = '.';
		spin_lock_irqsave(&mcu->rx_lock, flags);
		strscpy(mcu->cached_ver, (const char *)ver,
			sizeof(mcu->cached_ver));
		spin_unlock_irqrestore(&mcu->rx_lock, flags);
		dev_info(&mcu->serdev->dev, "MCU version: %s\n", ver);
	}

	/* Probe extended Type-C/USB role support (0x0E); ignore timeout on stock FW */
	role_ret = sy108_request_timeout(mcu, SY108_MCU_CMD_ROLE_EVENT, NULL, 0,
					 0xe0, 4, role_rsp, msecs_to_jiffies(400));
	if (role_ret == -ETIMEDOUT) {
		unsigned long flags;

		spin_lock_irqsave(&mcu->rx_lock, flags);
		if (mcu->timeouts)
			mcu->timeouts--;
		if (mcu->link_error == -ETIMEDOUT)
			mcu->link_error = 0;
		spin_unlock_irqrestore(&mcu->rx_lock, flags);
	} else if (!role_ret) {
		mcu->init_retries = 0;
		sy108_apply_role_state(mcu, role_rsp[0], role_rsp[1],
				       role_rsp[2], role_rsp[3]);
		dev_info(&mcu->serdev->dev,
			 "MCU Type-C role=%s port=%s pref=%s a_att=%u b_att=%u vbus_a=%u vbus_b=%u\n",
			 sy108_role_name(role_rsp[0]),
			 sy108_port_name(SY108_MCU_ACTIVE_PORT(role_rsp[1]),
					 false),
			 sy108_port_name(SY108_MCU_TARGET_PORT(role_rsp[1]),
					 true),
			 SY108_MCU_A_ATTACHED(role_rsp[1]),
			 SY108_MCU_B_ATTACHED(role_rsp[1]),
			 SY108_MCU_VBUS_A(role_rsp[2]),
			 SY108_MCU_VBUS_B(role_rsp[2]));
		return;
	}

	/*
	 * Retry cold-boot sync if UART wasn't ready yet (VERSION_GET failed) o
	 * once more for 0x0E in case an unsolicited boot frame collided.
	 */
	if (!READ_ONCE(mcu->stopping) && !READ_ONCE(mcu->in_iap) &&
	    ((ver_ret && mcu->init_retries < 5) ||
	     (!ver_ret && role_ret == -ETIMEDOUT && mcu->init_retries < 1))) {
		mcu->init_retries++;
		schedule_delayed_work(&mcu->init_work, msecs_to_jiffies(500));
	}
}

static int sy108_poweroff_notify(struct notifier_block *nb,
				 unsigned long action, void *data)
{
	struct sy108_mcu *mcu = container_of(nb, struct sy108_mcu, reboot);
	struct sy108_event event;
	unsigned long flags;

	if (action != SYS_POWER_OFF)
		return NOTIFY_DONE;

	spin_lock_irqsave(&mcu->rx_lock, flags);
	event = mcu->poweroff;
	spin_unlock_irqrestore(&mcu->rx_lock, flags);
	if (event.minor == SY108_MCU_CMD_POWEROFF_REQ && event.sequence)
		sy108_send_ack(mcu, &event);
	return NOTIFY_DONE;
}

/* IIO raw ADC channels 3..5 */
static int sy108_read_raw(struct iio_dev *indio,
			  struct iio_chan_spec const *chan, int *val, int *val2,
			  long mask)
{
	struct sy108_mcu *mcu = iio_priv(indio);
	u8 req[4] = { (u8)chan->channel, 0, 0, 0 };
	u8 rsp[4];
	int ret;

	if (mask != IIO_CHAN_INFO_RAW)
		return -EINVAL;
	ret = sy108_request(mcu, SY108_MCU_CMD_ADC_GET, req, sizeof(req), 0x10,
			    sizeof(rsp), rsp);
	if (ret)
		return ret;
	*val = get_unaligned_le16(rsp + 2);
	return IIO_VAL_INT;
}

static int sy108_fwnode_xlate(struct iio_dev *indio,
			      const struct fwnode_reference_args *args)
{
	unsigned int i;

	if (args->nargs != 1)
		return -EINVAL;
	for (i = 0; i < indio->num_channels; i++)
		if (indio->channels[i].channel == args->args[0])
			return i;
	return -EINVAL;
}

static const struct iio_info sy108_iio_info = {
	.read_raw = sy108_read_raw,
	.fwnode_xlate = sy108_fwnode_xlate,
};

#define SY108_ADC(n) \
	{ .type = IIO_VOLTAGE, \
	  .indexed = 1, \
	  .channel = n, \
	  .info_mask_separate = BIT(IIO_CHAN_INFO_RAW) }

static const struct iio_chan_spec sy108_channels[] = {
	SY108_ADC(3),
	SY108_ADC(4),
	SY108_ADC(5),
};

/* Sysfs interface */
static ssize_t firmware_version_show(struct device *dev,
				     struct device_attribute *attr, char *buf)
{
	struct sy108_mcu *mcu = dev_get_drvdata(dev);
	char version[65];
	unsigned int i;
	int ret;

	ret = sy108_request(mcu, SY108_MCU_CMD_VERSION_GET, NULL, 0, 0x60, 64,
			    (u8 *)version);
	if (ret)
		return ret;
	version[64] = '\0';
	for (i = 0; version[i]; i++)
		if (version[i] < 32 || version[i] > 126)
			version[i] = '.';
	strscpy(mcu->cached_ver, version, sizeof(mcu->cached_ver));
	return sysfs_emit(buf, "%s\n", version);
}
static DEVICE_ATTR_RO(firmware_version);

static int sy108_refresh_role(struct sy108_mcu *mcu)
{
	u8 rsp[4] = { 0 };
	int ret;

	ret = sy108_request_timeout(mcu, SY108_MCU_CMD_ROLE_EVENT, NULL, 0,
				    0xe0, 4, rsp, msecs_to_jiffies(400));
	if (!ret)
		sy108_apply_role_state(mcu, rsp[0], rsp[1], rsp[2], rsp[3]);
	return ret;
}

static ssize_t usb_role_show(struct device *dev, struct device_attribute *attr,
			     char *buf)
{
	struct sy108_mcu *mcu = dev_get_drvdata(dev);
	unsigned long flags;
	u8 role;

	(void)sy108_refresh_role(mcu);
	spin_lock_irqsave(&mcu->rx_lock, flags);
	role = mcu->usb_role;
	spin_unlock_irqrestore(&mcu->rx_lock, flags);

	return sysfs_emit(buf, "%s\n", sy108_role_name(role));
}

static ssize_t usb_role_store(struct device *dev, struct device_attribute *attr,
			      const char *buf, size_t count)
{
	struct sy108_mcu *mcu = dev_get_drvdata(dev);
	char copy[48], *p, *cmd_tok, *port_tok;
	u8 req[3] = { SY108_MCU_ROLE_OP_SET_MODE, 0, SY108_MCU_PORT_AUTO };
	u8 rsp[4] = { 0 };
	int ret;

	strscpy(copy, buf, sizeof(copy));
	p = strim(copy);
	cmd_tok = strsep(&p, " \t");
	if (!cmd_tok || !*cmd_tok)
		return -EINVAL;
	port_tok = p ? strim(p) : NULL;
	if (port_tok && *port_tok && sy108_parse_port_token(port_tok, &req[2]))
		return -EINVAL;

	if (!strcmp(cmd_tok, "auto") || !strcmp(cmd_tok, "drp")) {
		req[0] = SY108_MCU_ROLE_OP_SET_MODE;
		req[1] = 0;
	} else if (!strcmp(cmd_tok, "device") || !strcmp(cmd_tok, "ufp")) {
		req[0] = SY108_MCU_ROLE_OP_SET_MODE;
		req[1] = 1;
	} else if (!strcmp(cmd_tok, "host") || !strcmp(cmd_tok, "dfp")) {
		req[0] = SY108_MCU_ROLE_OP_SET_MODE;
		req[1] = 2;
	} else if (!strcmp(cmd_tok, "dr_swap")) {
		req[0] = SY108_MCU_ROLE_OP_DR_SWAP;
		req[1] = 0;
	} else if (!strcmp(cmd_tok, "pr_swap")) {
		req[0] = SY108_MCU_ROLE_OP_PR_SWAP;
		req[1] = 0;
	} else {
		return -EINVAL;
	}

	ret = sy108_request_timeout(mcu, SY108_MCU_CMD_ROLE_CTRL, req,
				    sizeof(req), 0xf0, 4, rsp,
				    msecs_to_jiffies(1000));
	if (ret == -ETIMEDOUT)
		return -EOPNOTSUPP;
	if (ret)
		return ret;
	if (rsp[0] != 0)
		return -EIO;

	sy108_apply_role_state(mcu, rsp[1], rsp[2], rsp[3], -1);
	return count;
}
static DEVICE_ATTR_RW(usb_role);

static ssize_t typec_port_show(struct device *dev,
			       struct device_attribute *attr, char *buf)
{
	struct sy108_mcu *mcu = dev_get_drvdata(dev);
	unsigned long flags;
	u8 state;

	(void)sy108_refresh_role(mcu);
	spin_lock_irqsave(&mcu->rx_lock, flags);
	state = mcu->typec_state;
	spin_unlock_irqrestore(&mcu->rx_lock, flags);

	return sysfs_emit(buf, "pref=%s active=%s\n",
			  sy108_port_name(SY108_MCU_TARGET_PORT(state), true),
			  sy108_port_name(SY108_MCU_ACTIVE_PORT(state), false));
}

static ssize_t typec_port_store(struct device *dev,
				struct device_attribute *attr,
				const char *buf, size_t count)
{
	struct sy108_mcu *mcu = dev_get_drvdata(dev);
	char copy[24];
	u8 port = SY108_MCU_PORT_AUTO;
	u8 req[3] = { SY108_MCU_ROLE_OP_SET_PORT, 0, SY108_MCU_PORT_AUTO };
	u8 rsp[4] = { 0 };
	int ret;

	strscpy(copy, buf, sizeof(copy));
	if (sy108_parse_port_token(strim(copy), &port))
		return -EINVAL;
	req[1] = port;
	req[2] = port;

	ret = sy108_request_timeout(mcu, SY108_MCU_CMD_ROLE_CTRL, req,
				    sizeof(req), 0xf0, 4, rsp,
				    msecs_to_jiffies(1000));
	if (ret == -ETIMEDOUT)
		return -EOPNOTSUPP;
	if (ret)
		return ret;
	if (rsp[0] != 0)
		return -EIO;

	sy108_apply_role_state(mcu, rsp[1], rsp[2], rsp[3], -1);
	return count;
}
static DEVICE_ATTR_RW(typec_port);

static ssize_t typec_status_show(struct device *dev,
				 struct device_attribute *attr, char *buf)
{
	struct sy108_mcu *mcu = dev_get_drvdata(dev);
	int ret;
	unsigned long flags;
	u8 role, state, vbus, pd;

	ret = sy108_refresh_role(mcu);

	spin_lock_irqsave(&mcu->rx_lock, flags);
	role = mcu->usb_role;
	state = mcu->typec_state;
	vbus = mcu->vbus_out;
	pd = mcu->pd_contract;
	spin_unlock_irqrestore(&mcu->rx_lock, flags);

	return sysfs_emit(buf,
			  "role=%s port=%s pref=%s a_att=%u b_att=%u b_role=%s b_drp=%u mux=%s vbus_a=%u vbus_b=%u dev_a=%u cc_a=%u pd_a=%u phone=%u ext=%s\n",
			  sy108_role_name(role),
			  sy108_port_name(SY108_MCU_ACTIVE_PORT(state), false),
			  sy108_port_name(SY108_MCU_TARGET_PORT(state), true),
			  SY108_MCU_A_ATTACHED(state),
			  SY108_MCU_B_ATTACHED(state),
			  sy108_role_name(SY108_MCU_B_ROLE(vbus)),
			  SY108_MCU_B_DRP_EN(state),
			  SY108_MCU_PA4_MUX(state) ? "phone" : "modem",
			  SY108_MCU_VBUS_A(vbus),
			  SY108_MCU_VBUS_B(vbus),
			  SY108_MCU_A_DEV_TYPE(vbus),
			  SY108_MCU_A_CC_TYPE(pd),
			  SY108_MCU_A_IS_PD(pd),
			  SY108_MCU_PHONE_ID(pd),
			  ret ? "unavailable" : "ok");
}
static DEVICE_ATTR_RO(typec_status);

static ssize_t event_show(struct device *dev, struct device_attribute *attr,
			  char *buf)
{
	struct sy108_mcu *mcu = dev_get_drvdata(dev);
	unsigned long flags;
	struct sy108_event event;
	const char *kind = "none";

	spin_lock_irqsave(&mcu->rx_lock, flags);
	event = mcu->last_event;
	spin_unlock_irqrestore(&mcu->rx_lock, flags);

	if (event.minor == SY108_MCU_CMD_POWEROFF_REQ)
		kind = "poweroff";
	else if (event.minor == SY108_MCU_CMD_RESET_USB_REQ)
		kind = "usb-reset";
	else if (event.minor == SY108_MCU_CMD_ROLE_EVENT)
		kind = "usb-role";

	return sysfs_emit(buf, "seq=%llu kind=%s role=%s\n", event.sequence,
			  kind, sy108_role_name(event.arg[0]));
}
static DEVICE_ATTR_RO(event);

static ssize_t status_show(struct device *dev, struct device_attribute *attr,
			   char *buf)
{
	struct sy108_mcu *mcu = dev_get_drvdata(dev);
	unsigned long flags;
	ssize_t count;

	spin_lock_irqsave(&mcu->rx_lock, flags);
	count = sysfs_emit(
		buf,
		"ver=%s in_iap=%d role=%s rx_bytes=%llu valid=%llu bad=%llu req=%llu tmo=%llu usb_reset=%llu role_ev=%llu poweroff=%llu link_err=%d\n",
		mcu->cached_ver[0] ? mcu->cached_ver : "unknown",
		mcu->in_iap ? 1 : 0, sy108_role_name(mcu->usb_role),
		mcu->rx_bytes, mcu->valid_frames, mcu->bad_frames,
		mcu->requests, mcu->timeouts, mcu->usb_reset_events,
		mcu->role_events, mcu->poweroff_events, mcu->link_error);
	spin_unlock_irqrestore(&mcu->rx_lock, flags);
	return count;
}
static DEVICE_ATTR_RO(status);

static struct attribute *sy108_attrs[] = {
	&dev_attr_firmware_version.attr,
	&dev_attr_usb_role.attr,
	&dev_attr_typec_port.attr,
	&dev_attr_typec_status.attr,
	&dev_attr_event.attr,
	&dev_attr_status.attr,
	NULL,
};
ATTRIBUTE_GROUPS(sy108);

/* /dev/sy108_mcu ioctl implementation for userspace CLI + IAP flashing */
static long sy108_misc_ioctl(struct file *filp, unsigned int cmd,
			     unsigned long arg)
{
	struct sy108_mcu *mcu = container_of(filp->private_data,
					     struct sy108_mcu, miscdev);
	void __user *uarg = (void __user *)arg;
	unsigned long flags;

	switch (cmd) {
	case SY108_MCU_IOC_CMD: {
		struct sy108_mcu_cmd_xfer xfer;
		unsigned long tmo;
		int ret;

		if (copy_from_user(&xfer, uarg, sizeof(xfer)))
			return -EFAULT;
		if (xfer.tx_len > 64 || xfer.expected_rx_len > 64)
			return -EINVAL;
		tmo = xfer.timeout_ms ? msecs_to_jiffies(xfer.timeout_ms) :
					SY108_TIMEOUT;
		ret = sy108_request_timeout(mcu, xfer.minor, xfer.tx_data,
					    xfer.tx_len, xfer.expected_rsp,
					    xfer.expected_rx_len, xfer.rx_data,
					    tmo);
		if (ret)
			return ret;
		if (xfer.minor == SY108_MCU_CMD_ROLE_EVENT &&
		    xfer.expected_rx_len >= 4)
			sy108_apply_role_state(mcu, xfer.rx_data[0],
					       xfer.rx_data[1], xfer.rx_data[2],
					       xfer.rx_data[3]);
		if (xfer.minor == SY108_MCU_CMD_ROLE_CTRL &&
		    xfer.expected_rx_len >= 3 && xfer.rx_data[0] == 0)
			sy108_apply_role_state(mcu, xfer.rx_data[1],
					       xfer.rx_data[2],
					       xfer.expected_rx_len >= 4 ?
						       xfer.rx_data[3] : 0,
					       -1);
		if (copy_to_user(uarg, &xfer, sizeof(xfer)))
			return -EFAULT;
		return 0;
	}
	case SY108_MCU_IOC_IAP_ENTER: {
		/* Exact LDROM jump command from stock /usr/bin/device:
		 * AA 5A 09 00 09 00 00 00 16
		 */
		static const u8 ldrom_cmd[9] = {
			0xaa, 0x5a, 0x09, 0x00, 0x09, 0x00, 0x00, 0x00, 0x16
		};
		int ret;

		mutex_lock(&mcu->command_lock);
		if (mcu->in_iap && mcu->iap_owner != filp) {
			mutex_unlock(&mcu->command_lock);
			return -EBUSY;
		}
		spin_lock_irqsave(&mcu->rx_lock, flags);
		if (mcu->stopping) {
			spin_unlock_irqrestore(&mcu->rx_lock, flags);
			mutex_unlock(&mcu->command_lock);
			return -ESHUTDOWN;
		}
		mcu->in_iap = true;
		mcu->iap_owner = filp;
		mcu->iap_waiting = false;
		mcu->iap_head = 0;
		mcu->iap_tail = 0;
		mcu->used = 0;
		spin_unlock_irqrestore(&mcu->rx_lock, flags);

		ret = sy108_write_all(mcu->serdev, ldrom_cmd, sizeof(ldrom_cmd),
				      SY108_TIMEOUT);
		msleep(350);
		spin_lock_irqsave(&mcu->rx_lock, flags);
		mcu->iap_head = 0;
		mcu->iap_tail = 0;
		spin_unlock_irqrestore(&mcu->rx_lock, flags);
		mutex_unlock(&mcu->command_lock);
		return ret;
	}
	case SY108_MCU_IOC_IAP_XFER: {
		struct sy108_mcu_iap_xfer xfer;
		unsigned long tmo;
		unsigned int avail;
		u8 drained = 0;
		int ret = 0;

		if (copy_from_user(&xfer, uarg, sizeof(xfer)))
			return -EFAULT;
		if (xfer.tx_len > 64 || xfer.expected_rx_len > 64 ||
		    (!xfer.tx_len && !xfer.expected_rx_len))
			return -EINVAL;
		tmo = xfer.timeout_ms ? msecs_to_jiffies(xfer.timeout_ms) :
					msecs_to_jiffies(2000);

		mutex_lock(&mcu->command_lock);
		if (READ_ONCE(mcu->stopping)) {
			mutex_unlock(&mcu->command_lock);
			return -ESHUTDOWN;
		}
		if (!mcu->in_iap) {
			mutex_unlock(&mcu->command_lock);
			return -EINVAL;
		}
		spin_lock_irqsave(&mcu->rx_lock, flags);
		if (xfer.tx_len > 0) {
			mcu->iap_head = 0;
			mcu->iap_tail = 0;
		}
		avail = mcu->iap_tail - mcu->iap_head;
		memset(xfer.rx_data, 0, sizeof(xfer.rx_data));
		if (xfer.tx_len == 0 && avail >= xfer.expected_rx_len) {
			while (drained < xfer.expected_rx_len &&
			       mcu->iap_head != mcu->iap_tail)
				xfer.rx_data[drained++] =
					mcu->iap_ring[mcu->iap_head++ & (sizeof(mcu->iap_ring) - 1)];
			xfer.actual_rx_len = drained;
			spin_unlock_irqrestore(&mcu->rx_lock, flags);
			mutex_unlock(&mcu->command_lock);
			if (copy_to_user(uarg, &xfer, sizeof(xfer)))
				return -EFAULT;
			return 0;
		}
		mcu->iap_expected = xfer.expected_rx_len;
		mcu->iap_waiting = (xfer.expected_rx_len > 0);
		reinit_completion(&mcu->iap_done);
		spin_unlock_irqrestore(&mcu->rx_lock, flags);

		if (xfer.tx_len > 0) {
			ret = sy108_write_all(mcu->serdev, xfer.tx_data,
					      xfer.tx_len, tmo);
			if (ret) {
				spin_lock_irqsave(&mcu->rx_lock, flags);
				mcu->iap_waiting = false;
				spin_unlock_irqrestore(&mcu->rx_lock, flags);
				mutex_unlock(&mcu->command_lock);
				return ret;
			}
		}

		if (xfer.expected_rx_len > 0 &&
		    !wait_for_completion_timeout(&mcu->iap_done, tmo))
			ret = -ETIMEDOUT;

		spin_lock_irqsave(&mcu->rx_lock, flags);
		mcu->iap_waiting = false;
		while (drained < xfer.expected_rx_len &&
		       mcu->iap_head != mcu->iap_tail)
			xfer.rx_data[drained++] =
				mcu->iap_ring[mcu->iap_head++ & (sizeof(mcu->iap_ring) - 1)];
		xfer.actual_rx_len = drained;
		spin_unlock_irqrestore(&mcu->rx_lock, flags);
		mutex_unlock(&mcu->command_lock);

		if (copy_to_user(uarg, &xfer, sizeof(xfer)))
			return -EFAULT;
		return ret;
	}
	case SY108_MCU_IOC_IAP_EXIT:
		mutex_lock(&mcu->command_lock);
		spin_lock_irqsave(&mcu->rx_lock, flags);
		mcu->in_iap = false;
		mcu->iap_owner = NULL;
		mcu->iap_waiting = false;
		mcu->used = 0;
		spin_unlock_irqrestore(&mcu->rx_lock, flags);
		mcu->init_retries = 0;
		mutex_unlock(&mcu->command_lock);
		schedule_delayed_work(&mcu->init_work, msecs_to_jiffies(300));
		return 0;
	case SY108_MCU_IOC_GET_INFO: {
		struct sy108_mcu_info info;

		memset(&info, 0, sizeof(info));
		spin_lock_irqsave(&mcu->rx_lock, flags);
		info.usb_role = mcu->usb_role;
		info.typec_state = mcu->typec_state;
		info.vbus_out = mcu->vbus_out;
		info.pd_contract = mcu->pd_contract;
		info.in_iap = mcu->in_iap ? 1 : 0;
		info.valid_frames = mcu->valid_frames;
		info.bad_frames = mcu->bad_frames;
		info.timeouts = mcu->timeouts;
		info.usb_reset_events = mcu->usb_reset_events;
		info.role_events = mcu->role_events;
		strscpy(info.firmware_version, mcu->cached_ver,
			sizeof(info.firmware_version));
		spin_unlock_irqrestore(&mcu->rx_lock, flags);
		if (copy_to_user(uarg, &info, sizeof(info)))
			return -EFAULT;
		return 0;
	}
	default:
		return -ENOTTY;
	}
}

static int sy108_misc_release(struct inode *inode, struct file *filp)
{
	struct sy108_mcu *mcu = container_of(filp->private_data,
					     struct sy108_mcu, miscdev);
	unsigned long flags;
	bool cleanup = false;

	mutex_lock(&mcu->command_lock);
	if (mcu->in_iap && mcu->iap_owner == filp) {
		spin_lock_irqsave(&mcu->rx_lock, flags);
		mcu->in_iap = false;
		mcu->iap_owner = NULL;
		mcu->iap_waiting = false;
		mcu->used = 0;
		spin_unlock_irqrestore(&mcu->rx_lock, flags);
		mcu->init_retries = 0;
		cleanup = true;
	}
	mutex_unlock(&mcu->command_lock);
	if (cleanup && !READ_ONCE(mcu->stopping))
		schedule_delayed_work(&mcu->init_work, msecs_to_jiffies(300));
	return 0;
}

static const struct file_operations sy108_misc_fops = {
	.owner = THIS_MODULE,
	.unlocked_ioctl = sy108_misc_ioctl,
	.compat_ioctl = sy108_misc_ioctl,
	.release = sy108_misc_release,
	.llseek = noop_llseek,
};

static int sy108_role_ctrl_sync(struct sy108_mcu *mcu, u8 op, u8 arg, u8 port)
{
	u8 req[3] = { op, arg, port };
	u8 rsp[4] = { 0 };
	int ret;

	ret = sy108_request_timeout(mcu, SY108_MCU_CMD_ROLE_CTRL, req,
				    sizeof(req), 0xf0, 4, rsp,
				    msecs_to_jiffies(1000));
	if (ret == -ETIMEDOUT)
		return -EOPNOTSUPP;
	if (ret)
		return ret;
	if (rsp[0] != 0)
		return -EIO;

	sy108_apply_role_state(mcu, rsp[1], rsp[2], rsp[3], -1);
	return 0;
}

static bool sy108_charger_is_dcp(struct sy108_mcu *mcu)
{
#if SY108_HAS_SPRD_CHARGER
	return mcu->pmic && sc27xx_charger_detect(mcu->pmic) == DCP_TYPE;
#else
	(void)mcu;
	return false;
#endif
}

static void sy108_dual_sink_work(struct work_struct *work)
{
	struct sy108_mcu *mcu = container_of(work, struct sy108_mcu,
					     dual_sink_work.work);
	unsigned long flags;
	u8 role, state, pd;
	u8 active, target;
	bool a_att, b_att, a_pd, probed;

	if (READ_ONCE(mcu->stopping) || READ_ONCE(mcu->in_iap))
		return;

	spin_lock_irqsave(&mcu->rx_lock, flags);
	role = mcu->usb_role;
	state = mcu->typec_state;
	pd = mcu->pd_contract;
	probed = mcu->dual_sink_probed;
	spin_unlock_irqrestore(&mcu->rx_lock, flags);

	active = SY108_MCU_ACTIVE_PORT(state);
	target = SY108_MCU_TARGET_PORT(state);
	a_att = SY108_MCU_A_ATTACHED(state);
	b_att = SY108_MCU_B_ATTACHED(state);
	a_pd = SY108_MCU_A_IS_PD(pd);

	if (role != SY108_MCU_USB_ROLE_DEVICE || !a_att || !b_att ||
	    target != SY108_MCU_PORT_AUTO || probed)
		return;

	if (sy108_usb0_carrier_up())
		return;

	if (active == SY108_MCU_PORT_A) {
		if (sy108_charger_is_dcp(mcu) || a_pd) {
			spin_lock_irqsave(&mcu->rx_lock, flags);
			mcu->dual_sink_probed = true;
			spin_unlock_irqrestore(&mcu->rx_lock, flags);
			sy108_role_ctrl_sync(mcu, SY108_MCU_ROLE_OP_PREFER_SINK,
					     SY108_MCU_PORT_B,
					     SY108_MCU_PORT_AUTO);
		}
		return;
	}

	if (active == SY108_MCU_PORT_B && !a_pd) {
		spin_lock_irqsave(&mcu->rx_lock, flags);
		mcu->dual_sink_probed = true;
		spin_unlock_irqrestore(&mcu->rx_lock, flags);

		if (sy108_role_ctrl_sync(mcu, SY108_MCU_ROLE_OP_PREFER_SINK,
					 SY108_MCU_PORT_A,
					 SY108_MCU_PORT_AUTO))
			return;
		msleep(250);
		if (READ_ONCE(mcu->stopping) || READ_ONCE(mcu->in_iap))
			return;
		if (sy108_charger_is_dcp(mcu))
			sy108_role_ctrl_sync(mcu, SY108_MCU_ROLE_OP_PREFER_SINK,
					     SY108_MCU_PORT_B,
					     SY108_MCU_PORT_AUTO);
	}
}

static int sy108_typec_try_role(struct typec_port *port, int role)
{
	struct sy108_typec_port *tp = typec_get_drvdata(port);
	u8 arg;

	if (!tp || !tp->mcu)
		return -ENODEV;
	if (role == TYPEC_SINK)
		arg = 0;
	else if (role == TYPEC_SOURCE)
		arg = 1;
	else if (role == TYPEC_NO_PREFERRED_ROLE)
		arg = 2;
	else
		return -EINVAL;

	return sy108_role_ctrl_sync(tp->mcu, SY108_MCU_ROLE_OP_SET_TRY_ROLE,
				    arg, tp->port_id);
}

static int sy108_typec_port_type_set(struct typec_port *port,
				     enum typec_port_type type)
{
	struct sy108_typec_port *tp = typec_get_drvdata(port);
	u8 arg;

	if (!tp || !tp->mcu)
		return -ENODEV;
	switch (type) {
	case TYPEC_PORT_DRP:
		arg = 0;
		break;
	case TYPEC_PORT_SNK:
		arg = 1;
		break;
	case TYPEC_PORT_SRC:
		arg = 2;
		break;
	default:
		return -EINVAL;
	}

	return sy108_role_ctrl_sync(tp->mcu, SY108_MCU_ROLE_OP_SET_PORT_TYPE,
				    arg, tp->port_id);
}

static int sy108_typec_dr_set(struct typec_port *port, enum typec_data_role role)
{
	struct sy108_typec_port *tp = typec_get_drvdata(port);
	unsigned long flags;
	u8 cur_role, active;
	bool want_host = (role == TYPEC_HOST);
	bool cur_host;

	if (!tp || !tp->mcu)
		return -ENODEV;

	spin_lock_irqsave(&tp->mcu->rx_lock, flags);
	cur_role = tp->mcu->usb_role;
	active = SY108_MCU_ACTIVE_PORT(tp->mcu->typec_state);
	spin_unlock_irqrestore(&tp->mcu->rx_lock, flags);

	if (active == tp->port_id && cur_role != SY108_MCU_USB_ROLE_NONE) {
		cur_host = (cur_role == SY108_MCU_USB_ROLE_HOST);
		if (cur_host == want_host)
			return 0;
	}

	return sy108_role_ctrl_sync(tp->mcu, SY108_MCU_ROLE_OP_DR_SWAP, 0,
				    tp->port_id);
}

static int sy108_typec_pr_set(struct typec_port *port, enum typec_role role)
{
	struct sy108_typec_port *tp = typec_get_drvdata(port);
	unsigned long flags;
	u8 vbus_out;
	bool cur_src;
	bool want_src = (role == TYPEC_SOURCE);

	if (!tp || !tp->mcu)
		return -ENODEV;

	spin_lock_irqsave(&tp->mcu->rx_lock, flags);
	vbus_out = tp->mcu->vbus_out;
	spin_unlock_irqrestore(&tp->mcu->rx_lock, flags);

	if (tp->port_id == SY108_MCU_PORT_A)
		cur_src = SY108_MCU_VBUS_A(vbus_out) ||
			  SY108_MCU_A_DEV_TYPE(vbus_out) == 3;
	else
		cur_src = SY108_MCU_VBUS_B(vbus_out) ||
			  SY108_MCU_B_ROLE(vbus_out) == SY108_MCU_USB_ROLE_HOST;

	if (cur_src == want_src)
		return 0;

	return sy108_role_ctrl_sync(tp->mcu, SY108_MCU_ROLE_OP_PR_SWAP, 0,
				    tp->port_id);
}

static const struct typec_operations sy108_typec_ops = {
	.try_role = sy108_typec_try_role,
	.port_type_set = sy108_typec_port_type_set,
	.dr_set = sy108_typec_dr_set,
	.pr_set = sy108_typec_pr_set,
};

static void sy108_unregister_typec_ports(struct sy108_mcu *mcu)
{
	unsigned int i;

	mutex_lock(&mcu->typec_lock);
	for (i = 0; i < ARRAY_SIZE(mcu->ports); i++) {
		if (!mcu->ports[i].registered)
			continue;
		if (mcu->ports[i].partner) {
			typec_unregister_partner(mcu->ports[i].partner);
			mcu->ports[i].partner = NULL;
		}
		if (mcu->ports[i].port) {
			typec_unregister_port(mcu->ports[i].port);
			mcu->ports[i].port = NULL;
		}
		mcu->ports[i].registered = false;
	}
	mutex_unlock(&mcu->typec_lock);
}

static void sy108_register_typec_ports(struct sy108_mcu *mcu)
{
	struct device *dev = &mcu->serdev->dev;
	unsigned int i;

	mutex_lock(&mcu->typec_lock);
	for (i = 0; i < ARRAY_SIZE(mcu->ports); i++) {
		struct typec_capability cap = {
			.type = TYPEC_PORT_DRP,
			.data = TYPEC_PORT_DRD,
			.revision = USB_TYPEC_REV_1_2,
			.pd_revision = 0x0200,
			.prefer_role = TYPEC_SINK,
			.usb_capability = (i == 0) ? USB_CAPABILITY_USB2 :
						     USB_CAPABILITY_USB3,
			.driver_data = &mcu->ports[i],
			.ops = &sy108_typec_ops,
		};

		mcu->ports[i].mcu = mcu;
		mcu->ports[i].port_id = (i == 0) ? SY108_MCU_PORT_A :
						   SY108_MCU_PORT_B;
		mcu->ports[i].port = typec_register_port(dev, &cap);
		if (IS_ERR(mcu->ports[i].port)) {
			dev_warn(dev, "failed to register typec port%u: %ld\n",
				 i, PTR_ERR(mcu->ports[i].port));
			mcu->ports[i].port = NULL;
			continue;
		}
		mcu->ports[i].registered = true;
	}
	mutex_unlock(&mcu->typec_lock);
}

static void sy108_stop(void *data)
{
	struct sy108_mcu *mcu = data;
	unsigned long flags;

	spin_lock_irqsave(&mcu->rx_lock, flags);
	WRITE_ONCE(mcu->stopping, true);
	if (mcu->waiting) {
		mcu->response_error = -ESHUTDOWN;
		mcu->waiting = false;
		complete(&mcu->response);
	}
	if (mcu->iap_waiting) {
		mcu->iap_waiting = false;
		complete(&mcu->iap_done);
	}
	spin_unlock_irqrestore(&mcu->rx_lock, flags);
	cancel_delayed_work_sync(&mcu->dual_sink_work);
	cancel_delayed_work_sync(&mcu->init_work);
	cancel_work_sync(&mcu->event_work);
	sy108_unregister_typec_ports(mcu);
	if (mcu->misc_registered) {
		mcu->misc_registered = false;
		misc_deregister(&mcu->miscdev);
	}
}

static void sy108_lookup_pmic(struct sy108_mcu *mcu)
{
	struct device_node *np;
	struct platform_device *adc_pdev;

	np = of_find_compatible_node(NULL, NULL, "sprd,sc2730-adc");
	if (!np)
		return;
	adc_pdev = of_find_device_by_node(np);
	of_node_put(np);
	if (!adc_pdev)
		return;
	if (adc_pdev->dev.parent)
		mcu->pmic = dev_get_regmap(adc_pdev->dev.parent, NULL);
	put_device(&adc_pdev->dev);
}

static int sy108_probe(struct serdev_device *serdev)
{
	struct device *dev = &serdev->dev;
	struct iio_dev *indio;
	struct sy108_mcu *mcu;
	int ret;

	indio = devm_iio_device_alloc(dev, sizeof(*mcu));
	if (!indio)
		return -ENOMEM;
	mcu = iio_priv(indio);
	mcu->indio = indio;
	mcu->serdev = serdev;
	mutex_init(&mcu->command_lock);
	mutex_init(&mcu->typec_lock);
	spin_lock_init(&mcu->rx_lock);
	init_completion(&mcu->response);
	init_completion(&mcu->iap_done);
	INIT_WORK(&mcu->event_work, sy108_events);
	INIT_DELAYED_WORK(&mcu->init_work, sy108_init_probe_work);
	INIT_DELAYED_WORK(&mcu->dual_sink_work, sy108_dual_sink_work);
	serdev_device_set_drvdata(serdev, mcu);
	serdev_device_set_client_ops(serdev, &sy108_serdev_ops);

	mcu->edev = devm_extcon_dev_allocate(dev, sy108_extcon_cable);
	if (IS_ERR(mcu->edev))
		return PTR_ERR(mcu->edev);
	ret = devm_extcon_dev_register(dev, mcu->edev);
	if (ret)
		return dev_err_probe(dev, ret, "failed to register mcu extcon\n");
	extcon_set_property_capability(mcu->edev, EXTCON_USB,
				       EXTCON_PROP_USB_SS);
	sy108_lookup_pmic(mcu);

	ret = devm_serdev_device_open(dev, serdev);
	if (ret)
		return ret;
	ret = devm_add_action_or_reset(dev, sy108_stop, mcu);
	if (ret)
		return ret;

	if (serdev_device_set_baudrate(serdev, 115200) != 115200)
		return -EINVAL;
	serdev_device_set_flow_control(serdev, false);
	ret = serdev_device_set_parity(serdev, SERDEV_PARITY_NONE);
	if (ret)
		return ret;

	indio->name = "sy108-mcu";
	indio->info = &sy108_iio_info;
	indio->modes = INDIO_DIRECT_MODE;
	indio->channels = sy108_channels;
	indio->num_channels = ARRAY_SIZE(sy108_channels);
	ret = devm_iio_device_register(dev, indio);
	if (ret)
		return ret;

	mcu->reboot.notifier_call = sy108_poweroff_notify;
	ret = devm_register_reboot_notifier(dev, &mcu->reboot);
	if (ret)
		return ret;

	mcu->miscdev.minor = MISC_DYNAMIC_MINOR;
	mcu->miscdev.name = "sy108_mcu";
	mcu->miscdev.fops = &sy108_misc_fops;
	mcu->miscdev.parent = dev;
	ret = misc_register(&mcu->miscdev);
	if (ret)
		return ret;
	mcu->misc_registered = true;

	sy108_register_typec_ports(mcu);

	schedule_delayed_work(&mcu->init_work, msecs_to_jiffies(200));
	dev_info(dev, "SY108 MCU serdev driver registered (/dev/sy108_mcu)\n");
	return 0;
}

static void sy108_shutdown(struct serdev_device *serdev)
{
	sy108_stop(serdev_device_get_drvdata(serdev));
}

static const struct of_device_id sy108_of_match[] = {
	{ .compatible = "meig,sy108-mcu" },
	{ .compatible = "soyea,sy108-mcu" },
	{ }
};
MODULE_DEVICE_TABLE(of, sy108_of_match);

static struct serdev_device_driver sy108_driver = {
	.probe = sy108_probe,
	.shutdown = sy108_shutdown,
	.driver = {
		.name = "sy108-mcu",
		.of_match_table = sy108_of_match,
		.dev_groups = sy108_groups,
	},
};
module_serdev_device_driver(sy108_driver);

MODULE_LICENSE("GPL");
MODULE_DESCRIPTION("SY108 CS32G020 MCU serdev driver, Type-C role extcon & IAP");
