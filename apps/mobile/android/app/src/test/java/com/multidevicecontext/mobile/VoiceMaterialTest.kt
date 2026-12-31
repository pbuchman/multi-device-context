package com.multidevicecontext.mobile

import java.io.File
import javax.xml.parsers.DocumentBuilderFactory
import org.junit.Assert.*
import org.junit.Test
import org.w3c.dom.Element

class VoiceMaterialTest {
    private val resources = File("src/main/res")

    private fun elements(file: File, tag: String = "*"): List<Element> {
        val nodes = DocumentBuilderFactory.newInstance().newDocumentBuilder().parse(file).getElementsByTagName(tag)
        return List(nodes.length) { nodes.item(it) as Element }
    }

    private fun checkLayout(nodes: List<Element>) {
        nodes.forEach { node ->
            val id = node.getAttribute("android:id")
            val allowed = when (node.tagName) {
                "Button" -> when (id) {
                    "@+id/record_action", "@+id/launcher_record" -> setOf("MdcAction.Filled")
                    "@+id/record_cancel" -> setOf("MdcAction.Tonal")
                    "@+id/launcher_pin" -> setOf("MdcAction.Pin")
                    "@+id/launcher_notifications", "@+id/record_notification_settings" -> setOf("MdcAction.Warning")
                    "@+id/launcher_open", "@+id/saved_note_open" -> setOf("MdcAction.Outlined")
                    else -> setOf("MdcAction")
                }
                "TextView" -> if (id.endsWith("_notification_warning")) setOf("MdcBody.Warning")
                    else setOf("MdcHeading", "MdcBody")
                "Chronometer" -> setOf("MdcDuration")
                "androidx.appcompat.widget.SwitchCompat" -> if (id == "@+id/launcher_hands_free")
                    setOf("MdcPreference.Pinned") else setOf("MdcPreference")
                "LinearLayout" -> if (id == "@+id/record_readout") setOf("MdcReadout") else return@forEach
                "ScrollView", "FrameLayout", "View", "ProgressBar", "ImageView", "include" -> return@forEach
                else -> error("Unregistered voice control ${node.tagName}")
            }
            val style = node.getAttribute("style")
            require(style.startsWith("@style/") && style.removePrefix("@style/") in allowed) { "$id uses $style" }
            for (i in 0 until node.attributes.length) {
                val name = node.attributes.item(i).nodeName.substringAfter(':')
                require(!name.startsWith("padding") && name !in setOf(
                    "textColor", "textSize", "textAppearance", "textStyle", "fontFamily", "background", "backgroundTint",
                    "minWidth", "minHeight", "letterSpacing", "thumb", "track", "elevation"
                )) { "$id overrides $name" }
            }
        }
    }

    @Test fun allVoiceLayoutsUseSharedStylesAndRejectLocalOverrides() {
        val layouts = resources.walkTopDown().filter { it.extension == "xml" && it.parentFile?.name?.startsWith("layout") == true }
        val controls = layouts.filter { it.name != "activity_main.xml" }.flatMap { elements(it) }.toList()
        checkLayout(controls)
        val primary = controls.first { it.getAttribute("android:id") == "@+id/record_action" }
        primary.setAttribute("android:padding", "1dp")
        assertThrows(IllegalArgumentException::class.java) { checkLayout(listOf(primary)) }
        val panel = controls.first { it.getAttribute("android:id") == "@+id/record_readout" }
        for (child in listOf("record_duration", "record_meter")) {
            assertSame(panel, controls.first { it.getAttribute("android:id") == "@+id/$child" }.parentNode)
        }
        panel.removeAttribute("style")
        assertThrows(IllegalArgumentException::class.java) { checkLayout(listOf(panel)) }
        val pin = controls.first { it.getAttribute("android:id") == "@+id/launcher_pin" }
        pin.setAttribute("style", "@style/MdcAction.Filled")
        assertThrows(IllegalArgumentException::class.java) { checkLayout(listOf(pin)) }
        val warning = controls.first { it.getAttribute("android:id") == "@+id/record_notification_warning" }
        warning.setAttribute("style", "@style/MdcBody")
        assertThrows(IllegalArgumentException::class.java) { checkLayout(listOf(warning)) }
    }

    @Test fun captureFeedbackChangesShapeOnlyForEnabledPresses() {
        fun checkSelector(items: List<Element>) {
            val press = items.first()
            require(press.getAttribute("android:state_pressed") == "true")
            require(press.getAttribute("android:state_enabled") == "true")
            fun radius(item: Element) = (item.getElementsByTagName("corners").item(0) as Element).getAttribute("android:radius")
            require(radius(press) == "@dimen/mdc_pressed_radius")
            require(radius(items.last()) == "@dimen/mdc_pill")
            require(items.any { it.getAttribute("android:state_focused") == "true" && it.getElementsByTagName("stroke").length == 1 })
        }
        for (name in listOf("voice_capture_action", "voice_saved_button")) {
            val items = elements(resources.resolve("drawable/$name.xml"), "item")
            checkSelector(items)
            items.first().removeAttribute("android:state_enabled")
            assertThrows(IllegalArgumentException::class.java) { checkSelector(items) }
        }
    }

    @Test fun disabledOverridesActiveStopBeforeFallingBackToStart() {
        fun checkRoles(items: List<Element>, stop: String, start: String) {
            require(items.first().getAttribute("android:state_enabled") == "false")
            require(items[1].getAttribute("android:state_activated") == "true")
            require(items[1].getAttribute("android:color") == "@color/$stop")
            require(items.last().getAttribute("android:color") == "@color/$start")
        }
        for (prefix in listOf("", "on_")) {
            val file = if (prefix.isEmpty()) "mdc_filled" else "mdc_filled_label"
            val items = elements(resources.resolve("color/$file.xml"), "item")
            val stop = "mdc_${prefix}error_container"
            val start = "mdc_${prefix}primary"
            checkRoles(items, stop, start)
            assertThrows(IllegalArgumentException::class.java) { checkRoles(items.reversed(), stop, start) }
        }
    }

    @Test fun lightAndDarkContainAllSemanticRoles() {
        fun roles(variant: String) = elements(resources.resolve("$variant/voice_record_colors.xml"), "color")
            .map { it.getAttribute("name") }.toSet() - "mdc_brand"
        val day = roles("values")
        assertTrue(day.containsAll(setOf("mdc_primary", "mdc_on_primary", "mdc_outline", "mdc_error", "mdc_background",
            "mdc_primary_container", "mdc_on_primary_container", "mdc_error_container", "mdc_on_error_container",
            "mdc_tonal", "mdc_on_tonal", "mdc_warning", "mdc_on_warning")))
        assertEquals(day, roles("values-night"))
    }
}
